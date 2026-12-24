import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../clock.js';
import { lockOrderPurchases, lockOrders, lockOrderUnits, lockUnitPurchases } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import type { EsimPurchase, UnitStatus } from '../generated/prisma/client.js';
import type { OutboxEventInput } from '../outbox/events.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { RefundService } from '../refunds/refund.service.js';
import { refreshOrder, soldForEndedUnits } from './purchase-attention.js';

/** A purchase, and the provider's order for it. */
export interface Sale {
  id: string;
  orderNo: string;
  /** From the purchase, as it was before the provider was asked. */
  known: Pick<EsimPurchase, 'providerOrderNo' | 'failureReportedAt'>;
}

/** One unit whose order, row and purchases are locked, as are the order's other units. */
export interface LockedUnit {
  tx: Tx;
  orderId: string;
  unitId: string;
  /** As they were when the lock was taken, the first attempt first. */
  attempts: EsimPurchase[];
  now: Date;
}

/** An eSIM bought for these is stored, but the unit stays as it is. */
const ENDED: UnitStatus[] = ['CANCELLED', 'REFUNDED'];

/**
 * What the outcome of one purchase means for its unit and the unit's other attempts, when the
 * provider can sell an eSIM for a purchase that we took for failed. `boughtLateAt` marks such an
 * attempt for as long as another one that was sent has no outcome. Then exactly one is used:
 * - the other one fails: the marked one is reopened, or issued at once if its eSIM is here
 * - the other one succeeds: the marked one is SURPLUS, and staff claim a credit
 */
@Injectable()
export class LatePurchaseService {
  private readonly logger = new Logger(LatePurchaseService.name);

  constructor(
    private readonly db: PrismaService,
    private readonly outbox: OutboxService,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly refunds: RefundService,
  ) {}

  /** Runs `work` in a transaction that has locked the unit's order, with its units and purchases. */
  inLockedUnit<T>(unitId: string, work: (locked: LockedUnit) => Promise<T>): Promise<T> {
    return this.db.runInTransaction(async (tx) => {
      const orderId = (await orderOfUnit(tx, unitId))!;
      await lockOrders(tx, [orderId]);
      // All of the order's, as a refund may have to be settled with this, which looks at them all.
      await lockOrderUnits(tx, orderId);
      await lockOrderPurchases(tx, orderId);
      const attempts = await lockUnitPurchases(tx, unitId);
      return work({ tx, orderId, unitId, attempts, now: await this.clock.now(tx) });
    });
  }

  /**
   * The provider has sold the eSIMs of these purchases, which are marked as failed. `actorId` is the
   * member of staff who found that out, by asking for another attempt.
   */
  async saveLatePurchases(unitId: string, sales: Sale[], actorId?: string): Promise<void> {
    const saved = await this.inLockedUnit(unitId, async (locked) => {
      const { tx, orderId, attempts, now } = locked;
      if (actorId) {
        await this.audit.record(tx, [
          {
            actorId,
            action: 'order.retry_found_sale',
            entity: 'Order',
            entityId: orderId,
            before: null,
            after: { unitId, purchaseIds: sales.map(({ id }) => id) },
          },
        ]);
      }
      const news = sales.filter((sale) => {
        const purchase = attempts.find(({ id }) => id === sale.id)!;
        // Otherwise it is resolved, or someone else has saved the same proof.
        if (purchase.status !== 'FAILED' || purchase.boughtLateAt) return false;
        // Otherwise the provider has reported the order as failed since it was asked.
        return (
          purchase.providerOrderNo === sale.known.providerOrderNo &&
          purchase.failureReportedAt?.getTime() === sale.known.failureReportedAt?.getTime()
        );
      });
      if (news.length === 0) return null;
      await tx.$executeRaw`
        UPDATE "EsimPurchase" p SET "providerOrderNo" = sale.order_no,
          "boughtLateAt" = ${now}::timestamptz, "failureDisprovedAt" = ${now}::timestamptz,
          "failureReportedAt" = NULL, "updatedAt" = now()
        FROM unnest(
          ${news.map((sale) => sale.id)}::uuid[], ${news.map((sale) => sale.orderNo)}::text[]
        ) AS sale(id, order_no)
        WHERE p.id = sale.id`;
      const reopened = await this.reopenLatePurchase(locked);
      if (!reopened) await this.markFinanceStale(locked);
      const isSpare = !reopened || news.length > 1;
      if (isSpare) await refreshOrder(tx, orderId, now, ['LATE_PURCHASE']);
      return { ids: news.map((sale) => sale.id).join(', '), reopened, isSpare };
    });
    if (!saved) return;
    const what = `Failed purchases that the provider sold after all: ${saved.ids}`;
    if (saved.isSpare) this.logger.error(`${what}. The unit may get more than one eSIM`);
    if (saved.reopened) this.logger.warn(`${what}: reopened`);
  }

  /**
   * Goes on with a purchase that the provider sold after all, so that its eSIM is used. An attempt
   * that was never sent gives way. False if there is no such purchase, or if another attempt was
   * sent and is not failed.
   */
  async reopenLatePurchase(locked: LockedUnit): Promise<boolean> {
    const { tx, orderId, unitId, now } = locked;
    // Read again: the caller has changed them.
    const attempts = await tx.esimPurchase.findMany({
      where: { unitId },
      orderBy: { attemptNo: 'asc' },
    });
    const bought = attempts.filter((attempt) => attempt.boughtLateAt);
    const late = bought.find((attempt) => attempt.iccid) ?? bought[0];
    if (!late || attempts.some(isSentAndLive)) return false;
    if (late.iccid) {
      await this.issue(locked, late.id);
      return true;
    }
    await cancelUnsent(locked);
    await tx.esimPurchase.update({
      where: { id: late.id },
      data: { status: 'SUBMITTED', failureCode: null, resolvedAt: null, boughtLateAt: null },
    });
    await setUnitStatus(locked, 'PURCHASING');
    await refreshOrder(tx, orderId, now, await soldForEndedUnits(tx, [late.id]));
    await this.markFinanceStale(locked);
    return true;
  }

  /**
   * Gives the unit the eSIM of this purchase, which is already saved on it. No other attempt that
   * was sent may be live. The others that were bought are surplus now.
   */
  async issue(locked: LockedUnit, purchaseId: string): Promise<void> {
    const { tx, orderId, unitId, now } = locked;
    // First, as a unit can't have two live purchases.
    await cancelUnsent(locked, purchaseId);
    await tx.esimPurchase.update({
      where: { id: purchaseId },
      data: {
        status: 'SUCCEEDED',
        failureCode: null,
        failureReportedAt: null,
        boughtLateAt: null,
        resolvedAt: now,
      },
    });
    const surplus = await tx.esimPurchase.updateManyAndReturn({
      where: { unitId, boughtLateAt: { not: null } },
      data: { status: 'SURPLUS', boughtLateAt: null },
      select: { id: true },
    });
    await setUnitStatus(locked, 'ISSUED');
    const soldIds = [purchaseId, ...surplus.map(({ id }) => id)];
    await refreshOrder(tx, orderId, now, [
      ...(surplus.length > 0 ? (['SURPLUS_ESIM'] as const) : []),
      ...(await soldForEndedUnits(tx, soldIds)),
    ]);
    const isDeliverable = await tx.esimUnit.count({
      where: { id: unitId, status: 'ISSUED', deliveryHold: false },
    });
    const events: OutboxEventInput[] = [{ type: 'finance.stale', entityId: orderId }];
    if (isDeliverable) events.push({ type: 'esim.issued', entityId: unitId });
    await this.outbox.add(tx, events);
  }

  /**
   * After a purchase has been marked as failed. A late purchase takes its place if there is one,
   * and the unit fails only if no other attempt can still give it an eSIM.
   */
  async followFailure(locked: LockedUnit): Promise<void> {
    const { tx, orderId, unitId, now } = locked;
    if (await this.reopenLatePurchase(locked)) return;
    const live = await tx.esimPurchase.count({
      where: { unitId, status: { in: ['CREATED', 'SUBMITTED', 'SUCCEEDED'] } },
    });
    const hasFailed = live === 0 && (await setUnitStatus(locked, 'FAILED'));
    await refreshOrder(tx, orderId, now, hasFailed ? ['PURCHASE_FAILED'] : []);
    if (live === 0) await this.refunds.settleWithoutSale(tx, orderId, unitId);
    await this.markFinanceStale(locked);
  }

  markFinanceStale({ tx, orderId }: LockedUnit): Promise<void> {
    return this.outbox.add(tx, [{ type: 'finance.stale', entityId: orderId }]);
  }
}

/** It has bought an eSIM, or may still do so. */
export const isSentAndLive = ({ status }: EsimPurchase) =>
  status === 'SUBMITTED' || status === 'SUCCEEDED';

export async function orderOfUnit(tx: Tx, unitId: string): Promise<string | undefined> {
  const unit = await tx.esimUnit.findUnique({
    where: { id: unitId },
    select: { orderItem: { select: { orderId: true } } },
  });
  return unit?.orderItem.orderId;
}

/** Cancels the unit's attempt that was never sent, unless it is `except`. */
async function cancelUnsent({ tx, unitId, now }: LockedUnit, except?: string): Promise<void> {
  await tx.esimPurchase.updateMany({
    where: { unitId, status: 'CREATED', id: { not: except } },
    data: { status: 'CANCELLED', resolvedAt: now },
  });
}

/** False if the unit has ended, and stays as it is. */
async function setUnitStatus({ tx, unitId }: LockedUnit, status: UnitStatus): Promise<boolean> {
  const { count } = await tx.esimUnit.updateMany({
    where: { id: unitId, status: { notIn: ENDED } },
    data: { status },
  });
  return count === 1;
}
