import { createHash, createHmac } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { Clock } from '../clock.js';
import { orderPageConfig } from '../config.js';
import { lockOrders, lockOrderUnits } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import { refreshOrderStatus } from '../orders/order-status.js';
import { RetryLater } from '../outbox/handlers.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { orderOfUnit } from './late-purchase.service.js';
import { type Mail, MailError, Mailer } from './mailer.js';

/**
 * `HELD`: the unit is on hold, cancelled, refunded or not issued yet, or the order's email was
 * given up.
 */
export type DeliveryResult = 'SENT' | 'HELD' | 'NO_EMAIL' | 'ALREADY_SENT';

/** An attempt still `PENDING` after this long was left behind, and is taken over. */
const SENDING_TIMEOUT_MS = 2 * 60_000;
/** When to look again while another worker is sending. */
const BUSY_RETRY_MS = 15_000;
/** A send that still fails this long after the first try is given up. */
const GIVE_UP_AFTER_MS = 24 * 60 * 60_000;
/** The mail service won't take this mail however often it is sent. 408 and 429 pass. */
const REFUSED_FOR_GOOD = /^MAIL_HTTP_4(?!08|29)\d\d$/;

/** What the database stores instead of the token. */
export const hashPageToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** One email to send, with the attempts recorded for it. */
interface Claim {
  orderId: string;
  unitIds: string[];
  attemptIds: string[];
  mail: Mail;
}

/** Emails buyers the link to their order page, and never the eSIM itself. */
@Injectable()
export class DeliveryService {
  private readonly logger = new Logger(DeliveryService.name);
  private readonly page = orderPageConfig();

  constructor(
    private readonly db: PrismaService,
    private readonly mailer: Mailer,
    private readonly outbox: OutboxService,
    private readonly clock: Clock,
  ) {}

  /**
   * Sends one email for all units of this unit's order that are ready now, and marks them
   * delivered. Throws `RetryLater` while another worker is sending for the order, and `MailError`
   * if the send fails, or `UnrecoverableError` if it also flags the order `DELIVERY_FAILED`. A
   * crash between sending and saving repeats the email, with the same link.
   */
  async deliver(unitId: string): Promise<DeliveryResult> {
    const claim = await this.claim(unitId);
    if (typeof claim === 'string') return claim;
    try {
      await this.mailer.send(claim.mail);
    } catch (error) {
      const code = error instanceof MailError ? error.message : 'MAIL_ERROR';
      if (!(await this.recordFailure(claim, code))) throw error;
      this.logger.error(`Order ${claim.orderId}: gave up on the email: ${code}`);
      throw new UnrecoverableError(code);
    }
    await this.complete(claim);
    this.logger.log(`Order ${claim.orderId}: link emailed, units covered: ${claim.unitIds.length}`);
    return 'SENT';
  }

  /**
   * The order's page, which is the same every time. Only the hash of its token is saved, and the
   * page is found by it from then on.
   */
  async createPageLink(orderId: string): Promise<string> {
    const token = createHmac('sha256', this.page.secret).update(`v1:${orderId}`).digest('base64url');
    // Joins the caller's transaction, which may hold a lock on the order.
    await this.db.runInTransaction((tx) =>
      tx.order.update({
        where: { id: orderId },
        data: { accessTokenHash: hashPageToken(token) },
        select: { id: true },
      }),
    );
    return `${this.page.url}/${token}`;
  }

  /** Records that this worker is about to send, unless there is nothing to send. */
  private claim(unitId: string): Promise<Claim | Exclude<DeliveryResult, 'SENT'>> {
    return this.db.runInTransaction(async (tx) => {
      const orderId = await orderOfUnit(tx, unitId);
      if (!orderId) return 'HELD';
      await lockOrders(tx, [orderId]);
      const units = await lockOrderUnits(tx, orderId);
      const unit = units.find(({ id }) => id === unitId)!;
      if (unit.status === 'DELIVERED') return 'ALREADY_SENT';
      if (unit.status !== 'ISSUED' || unit.deliveryHold) return 'HELD';
      const order = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { buyerEmail: true, externalOrderId: true, attentionReason: true },
      });
      if (order.attentionReason?.split(',').includes('DELIVERY_FAILED')) return 'HELD';
      if (!order.buyerEmail) {
        await refreshOrderStatus(tx, orderId, { add: ['NO_BUYER_EMAIL'] });
        return 'NO_EMAIL';
      }

      const unitIds = units
        .filter(({ status, deliveryHold }) => status === 'ISSUED' && !deliveryHold)
        .map(({ id }) => id);
      const pending = await tx.deliveryAttempt.findMany({
        where: { unitId: { in: unitIds }, status: 'PENDING' },
        select: { id: true, createdAt: true },
      });
      const now = await this.clock.now(tx);
      const isBusy = pending.some(
        ({ createdAt }) => now.getTime() - createdAt.getTime() < SENDING_TIMEOUT_MS,
      );
      if (isBusy) throw new RetryLater(BUSY_RETRY_MS, 'Another worker is sending for this order');
      await tx.deliveryAttempt.updateMany({
        where: { id: { in: pending.map(({ id }) => id) } },
        data: { status: 'FAILED', error: 'TAKEN_OVER' },
      });
      const attempts = await tx.deliveryAttempt.createManyAndReturn({
        data: unitIds.map((id) => ({ unitId: id, medium: 'EMAIL' as const, createdAt: now })),
        select: { id: true },
      });
      const link = await this.createPageLink(orderId);
      return {
        orderId,
        unitIds,
        attemptIds: attempts.map(({ id }) => id),
        mail: readyMail(order.buyerEmail, order.externalOrderId, unitIds.length, link),
      };
    });
  }

  /** Marks the attempts failed. True if the order is now flagged, and no one should try again. */
  private recordFailure(
    { orderId, unitIds, attemptIds, mail }: Claim,
    code: string,
  ): Promise<boolean> {
    return this.db.runInTransaction(async (tx) => {
      await lockOrders(tx, [orderId]);
      const units = await lockOrderUnits(tx, orderId);
      const { count } = await tx.deliveryAttempt.updateMany({
        where: { id: { in: attemptIds }, status: 'PENDING' },
        data: { status: 'FAILED', error: code },
      });
      // Taken over: the other worker decides.
      if (count === 0) return false;
      const { buyerEmail } = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { buyerEmail: true },
      });
      const covered = new Set(unitIds);
      const isWaiting = units.some(
        (u) => covered.has(u.id) && u.status === 'ISSUED' && !u.deliveryHold,
      );
      // Held or cancelled meanwhile, or the address has changed: nothing to flag.
      if (!isWaiting || buyerEmail !== mail.to) return false;
      if (!REFUSED_FOR_GOOD.test(code)) {
        // The first try for these units since their last email, at the address they have now.
        const [tries] = await tx.$queryRaw<[{ first: Date }]>`
          SELECT min("createdAt") AS first FROM "DeliveryAttempt"
          WHERE "unitId" = ANY(${unitIds}::uuid[]) AND status = 'FAILED'
            AND error IS DISTINCT FROM 'OLD_ADDRESS'
            AND "createdAt" > COALESCE((
              SELECT max("createdAt") FROM "DeliveryAttempt"
              WHERE "unitId" = ANY(${unitIds}::uuid[]) AND status = 'SENT'), '-infinity')`;
        const now = await this.clock.now(tx);
        if (now.getTime() - tries.first.getTime() < GIVE_UP_AFTER_MS) return false;
      }
      await refreshOrderStatus(tx, orderId, { add: ['DELIVERY_FAILED'] });
      return true;
    });
  }

  /** Saves that the email was sent. A unit held or refunded meanwhile isn't marked delivered. */
  private complete({ orderId, unitIds, attemptIds }: Claim): Promise<void> {
    return this.db.runInTransaction(async (tx) => {
      await lockOrders(tx, [orderId]);
      const units = await lockOrderUnits(tx, orderId);
      const now = await this.clock.now(tx);
      await tx.deliveryAttempt.updateMany({
        where: { id: { in: attemptIds } },
        data: { status: 'SENT', sentAt: now, error: null },
      });
      const covered = new Set(unitIds);
      const delivered = new Set(
        units
          .filter((u) => covered.has(u.id) && u.status === 'ISSUED' && !u.deliveryHold)
          .map(({ id }) => id),
      );
      if (delivered.size === 0) return;
      await tx.esimUnit.updateMany({
        where: { id: { in: [...delivered] } },
        data: { status: 'DELIVERED', deliveredAt: now },
      });
      await refreshOrderStatus(tx, orderId);
      // Only true once: there is nothing left to deliver afterwards.
      const isFulfilled = units.every(
        ({ id, status }) =>
          delivered.has(id) || ['DELIVERED', 'CANCELLED', 'REFUNDED'].includes(status),
      );
      if (!isFulfilled) return;
      // An item with an unknown SKU has no units until staff add them.
      const [{ lacking }] = await tx.$queryRaw<[{ lacking: boolean }]>`
        SELECT EXISTS (
          SELECT 1 FROM "OrderItem" i
          WHERE i."orderId" = ${orderId}::uuid AND i."cancelledAt" IS NULL
            AND i.quantity > (SELECT count(*) FROM "EsimUnit" u WHERE u."orderItemId" = i.id)
        ) AS lacking`;
      if (!lacking) await this.outbox.add(tx, [{ type: 'order.fulfilled', entityId: orderId }]);
    });
  }
}

/** Names no address and no eSIM: the link is the only way to the QR codes. */
function readyMail(to: string, orderNo: string, count: number, link: string): Mail {
  const [esims, are] = count === 1 ? ['eSIM', 'is'] : ['eSIMs', 'are'];
  return {
    to,
    subject: `Your ${esims} ${are} ready (order ${orderNo})`,
    text: [
      `Order ${orderNo}: ${count} ${esims} ${are} ready.`,
      `Open your order page to see the QR code${count === 1 ? '' : 's'}:\n${link}`,
      'Install shortly before you travel, while you have a good internet connection.',
    ].join('\n\n'),
  };
}
