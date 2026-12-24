import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../clock.js';
import { lockOrders, lockPurchases, lockUnits } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import { type AttentionReason, refreshOrderStatus } from '../orders/order-status.js';
import { RetryLater } from '../outbox/handlers.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { ProviderClient } from '../provider/provider.client.js';
import { ProviderError, type ProviderOrder } from '../provider/provider.types.js';

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;

const FIRST_RETRY_MS = 5 * SECOND_MS;
const MAX_RETRY_MS = 5 * MINUTE_MS;
/** The random part of a delay, as a share of the rest. */
const JITTER = 0.2;

const LOOK_UP_EVERY_MS = MINUTE_MS;
/** An order still missing this long after the last send was never made. */
const MISSING_AFTER_MS = 10 * MINUTE_MS;
/** The failure code when the provider refused nothing, but has no such order. */
const NOT_FOUND = 'NOT_FOUND';

/** Why `retryFailed` did nothing. */
export type RetryRefusal =
  | 'UNIT_NOT_FOUND'
  | 'UNIT_ON_HOLD'
  /** Not failed, or someone else has just started the next attempt. */
  | 'UNIT_NOT_FAILED'
  | 'PURCHASE_NOT_FAILED';

export class RetryRefusedError extends Error {
  override name = 'RetryRefusedError';

  constructor(readonly code: RetryRefusal) {
    super(`The purchase can't be tried again: ${code}`);
  }
}

/** A purchase as one run of `submit` found it, or as it saved it before sending. */
interface Attempt {
  id: string;
  unitId: string;
  channelOrderNo: string;
  idempotencyKey: string;
  productCode: string;
  /** Tells whether another run has sent it since. */
  sendCount: number;
  lastSentAt: Date | null;
  /** A refusal that proves nothing yet, because an earlier send may have bought the eSIM. */
  failureCode: string | null;
  /** False when it may only be looked up. */
  maySend: boolean;
}

/**
 * Buys one eSIM per unit. Buying twice is the worst outcome, so a purchase keeps its idempotency
 * key for as long as its outcome is unknown, and gets a new attempt only after a proven failure.
 */
@Injectable()
export class PurchaseService {
  private readonly logger = new Logger(PurchaseService.name);

  constructor(
    private readonly db: PrismaService,
    private readonly provider: ProviderClient,
    private readonly outbox: OutboxService,
    private readonly clock: Clock,
  ) {}

  /**
   * Sends the purchase, or finds out what became of an earlier send. Throws RetryLater for as long
   * as the outcome is unknown. Safe to call any number of times, also at once.
   */
  async submit(purchaseId: string): Promise<void> {
    const attempt = await this.claim(purchaseId);
    if (!attempt) return;
    if (!attempt.maySend) return this.lookUp(attempt);

    const { productCode, channelOrderNo, idempotencyKey, sendCount } = attempt;
    const result = await this.provider.createOrder({ productCode, channelOrderNo, idempotencyKey });
    switch (result.kind) {
      case 'ACCEPTED':
        return this.saveAccepted(purchaseId, result.providerOrderNo);
      case 'RETRY':
        throw new RetryLater(retryDelay(sendCount), result.reason);
      case 'FAILED':
        // Final only if this was the only send. Otherwise an earlier one may have bought it.
        if (sendCount === 1 && (await this.fail(attempt, result.code))) return;
        if (!(await this.savePendingRefusal(purchaseId, result.code))) return;
        return this.lookUp({ ...attempt, failureCode: result.code });
    }
  }

  /**
   * Starts a new attempt for a unit whose purchase has failed, and returns the new purchase's id.
   * Throws RetryRefusedError when that isn't safe.
   */
  async retryFailed(unitId: string, actorId: string): Promise<string> {
    const { purchaseId, attemptNo } = await this.db.runInTransaction(async (tx) => {
      const orderId = await orderOfUnit(tx, unitId);
      if (!orderId) throw new RetryRefusedError('UNIT_NOT_FOUND');
      await lockOrders(tx, [orderId]);
      await lockUnits(tx, [unitId]);
      const unit = await tx.esimUnit.findUniqueOrThrow({
        where: { id: unitId },
        select: {
          status: true,
          deliveryHold: true,
          orderItem: { select: { product: { select: { netPriceUsd: true } } } },
          purchases: { orderBy: { attemptNo: 'desc' }, take: 1 },
        },
      });
      const [latest] = unit.purchases;
      if (unit.deliveryHold) throw new RetryRefusedError('UNIT_ON_HOLD');
      if (unit.status !== 'FAILED') throw new RetryRefusedError('UNIT_NOT_FAILED');
      if (latest?.status !== 'FAILED') throw new RetryRefusedError('PURCHASE_NOT_FAILED');

      const attemptNo = latest.attemptNo + 1;
      const { id: purchaseId } = await tx.esimPurchase.create({
        data: {
          unitId,
          attemptNo,
          idempotencyKey: randomUUID(),
          channelOrderNo: latest.channelOrderNo.replace(/-A\d+$/, `-A${attemptNo}`),
          costUsd: unit.orderItem.product!.netPriceUsd,
        },
        select: { id: true },
      });
      await tx.esimUnit.update({ where: { id: unitId }, data: { status: 'PENDING' } });
      const failedUnits = await tx.esimUnit.count({
        where: { orderItem: { orderId }, status: 'FAILED' },
      });
      const settled: AttentionReason[] = failedUnits === 0 ? ['PURCHASE_FAILED'] : [];
      await refreshOrderStatus(tx, orderId, { remove: settled });
      await this.outbox.add(tx, [{ type: 'purchase.requested', entityId: purchaseId }]);
      return { purchaseId, attemptNo };
    });
    this.logger.log({ actorId, unitId, purchaseId, attemptNo }, 'Buying again after a failure');
    return purchaseId;
  }

  /**
   * Null when there is nothing to do. Otherwise the send is on record before it is made, so a
   * crash can only lead to another send with the same key.
   */
  private claim(purchaseId: string): Promise<Attempt | null> {
    return this.db.runInTransaction(async (tx) => {
      const found = await tx.esimPurchase.findUnique({
        where: { id: purchaseId },
        select: { unitId: true },
      });
      if (!found) return null;
      await lockUnits(tx, [found.unitId]);
      await lockPurchases(tx, [purchaseId]);
      const { unit, status, submittedAt, providerOrderNo, ...purchase } =
        await tx.esimPurchase.findUniqueOrThrow({
          where: { id: purchaseId },
          select: {
            id: true,
            unitId: true,
            channelOrderNo: true,
            idempotencyKey: true,
            status: true,
            providerOrderNo: true,
            failureCode: true,
            sendCount: true,
            submittedAt: true,
            lastSentAt: true,
            unit: {
              select: {
                status: true,
                deliveryHold: true,
                orderItem: { select: { product: { select: { productCode: true } } } },
              },
            },
          },
        });
      const isNew = status === 'CREATED';
      const isUnknown = status === 'SUBMITTED' && providerOrderNo === null;
      if (!isNew && !isUnknown) return null;

      const { productCode } = unit.orderItem.product!;
      const isClaimable = unit.status === (isNew ? 'PENDING' : 'PURCHASING') && !unit.deliveryHold;
      if (!isClaimable || purchase.failureCode !== null) {
        return isNew ? null : { ...purchase, productCode, maySend: false };
      }

      const sent = {
        sendCount: purchase.sendCount + 1,
        lastSentAt: this.clock.now(),
      };
      await tx.esimUnit.update({ where: { id: found.unitId }, data: { status: 'PURCHASING' } });
      await tx.esimPurchase.update({
        where: { id: purchaseId },
        data: { ...sent, status: 'SUBMITTED', submittedAt: submittedAt ?? sent.lastSentAt },
      });
      return { ...purchase, ...sent, productCode, maySend: true };
    });
  }

  private async lookUp(attempt: Attempt): Promise<void> {
    const { id, channelOrderNo, lastSentAt, failureCode } = attempt;
    const lookedUpAt = this.clock.now().getTime();
    let order: ProviderOrder | null;
    try {
      order = await this.provider.findOrder(channelOrderNo);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      throw new RetryLater(LOOK_UP_EVERY_MS, error.message);
    }
    if (order) return this.saveAccepted(id, order.orderNo);

    const isMissing = lastSentAt && lookedUpAt - lastSentAt.getTime() >= MISSING_AFTER_MS;
    if (isMissing && (await this.fail(attempt, failureCode ?? NOT_FOUND))) return;
    throw new RetryLater(LOOK_UP_EVERY_MS, 'the provider has no such order yet');
  }

  /** Leaves the status alone: the webhook may have come first and resolved the purchase. */
  private async saveAccepted(purchaseId: string, providerOrderNo: string): Promise<void> {
    const [saved] = await this.db.$queryRaw<{ status: string }[]>`
      UPDATE "EsimPurchase" SET "providerOrderNo" = ${providerOrderNo},
        "failureCode" = CASE WHEN status = 'SUBMITTED' THEN NULL ELSE "failureCode" END,
        "updatedAt" = now()
      WHERE id = ${purchaseId}::uuid AND "providerOrderNo" IS NULL
      RETURNING status`;
    if (saved?.status === 'FAILED') {
      this.logger.error(`Purchase ${purchaseId} was accepted, but is already marked as failed`);
    }
  }

  /** False if the purchase is no longer waiting for an answer. */
  private async savePendingRefusal(purchaseId: string, code: string): Promise<boolean> {
    const saved = await this.db.$executeRaw`
      UPDATE "EsimPurchase" SET "failureCode" = ${code}, "updatedAt" = now()
      WHERE id = ${purchaseId}::uuid AND status = 'SUBMITTED' AND "providerOrderNo" IS NULL`;
    return saved === 1;
  }

  /** False, with nothing changed, if it was resolved or sent again since `attempt` was read. */
  private async fail({ id, unitId, sendCount }: Attempt, code: string): Promise<boolean> {
    const failed = await this.db.runInTransaction(async (tx) => {
      const orderId = (await orderOfUnit(tx, unitId))!;
      await lockOrders(tx, [orderId]);
      await lockUnits(tx, [unitId]);
      const updated = await tx.$executeRaw`
        UPDATE "EsimPurchase" SET status = 'FAILED', "failureCode" = ${code},
          "resolvedAt" = ${this.clock.now()}::timestamptz, "updatedAt" = now()
        WHERE id = ${id}::uuid AND status = 'SUBMITTED' AND "providerOrderNo" IS NULL
          AND "sendCount" = ${sendCount}`;
      if (updated === 0) return false;
      await tx.esimUnit.updateMany({
        where: { id: unitId, status: { notIn: ['CANCELLED', 'REFUNDED'] } },
        data: { status: 'FAILED' },
      });
      await refreshOrderStatus(tx, orderId, { add: ['PURCHASE_FAILED'] });
      await this.outbox.add(tx, [{ type: 'finance.stale', entityId: orderId }]);
      return true;
    });
    if (failed) this.logger.warn(`Purchase ${id} failed: ${code}`);
    return failed;
  }
}

async function orderOfUnit(tx: Tx, unitId: string): Promise<string | undefined> {
  const unit = await tx.esimUnit.findUnique({
    where: { id: unitId },
    select: { orderItem: { select: { orderId: true } } },
  });
  return unit?.orderItem.orderId;
}

/** Doubles with every send. The random part keeps purchases that failed together apart. */
function retryDelay(sendCount: number): number {
  const base = Math.min(FIRST_RETRY_MS * 2 ** (sendCount - 1), MAX_RETRY_MS / (1 + JITTER));
  return Math.round(base * (1 + JITTER * Math.random()));
}
