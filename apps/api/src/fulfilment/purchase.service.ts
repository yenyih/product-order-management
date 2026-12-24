import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { MAX_CHANNEL_ORDER_NO } from '../channel-prefix.js';
import { Clock } from '../clock.js';
import { lockOrders, lockUnitPurchases, lockUnits } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import type { EsimPurchase } from '../generated/prisma/client.js';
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

/**
 * From just before the claim. A process that froze longer sends nothing, so that this stays far
 * below MISSING_AFTER_MS.
 */
const SEND_WITHIN_MS = MINUTE_MS;
/**
 * The provider doesn't say how long it remembers an idempotency key. After this long without a
 * send, the order is looked up before the key is used again.
 */
const TRUST_KEY_FOR_MS = 60 * MINUTE_MS;

const LOOK_UP_EVERY_MS = MINUTE_MS;
/**
 * We take an order that is still missing this long after the last send for one that was never
 * made. That is an assumption: the provider doesn't say how soon its lookup shows an order. If it
 * is wrong, the purchase is reopened or flagged once anything shows the order.
 */
const MISSING_AFTER_MS = 10 * MINUTE_MS;
/** The failure code when the provider refused nothing, but has no such order. */
const NOT_FOUND = 'NOT_FOUND';

/** Why `retryFailed` did nothing. */
export type RetryRefusal =
  | 'UNIT_NOT_FOUND'
  | 'UNIT_ON_HOLD'
  /** Not failed, or someone else has just started the next attempt. */
  | 'UNIT_NOT_FAILED'
  | 'PURCHASE_NOT_FAILED'
  /** The provider has sold us an eSIM for a failed attempt, so another would be a second one. */
  | 'ALREADY_BOUGHT'
  /** The provider couldn't be asked about every failed attempt, or another has failed since. */
  | 'TRY_AGAIN_LATER'
  /** The next order number would be longer than the provider takes. */
  | 'ORDER_NUMBER_TOO_LONG';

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
  /** CANCEL if the unit already has an eSIM from another attempt, or may get one. */
  next: 'SEND' | 'LOOK_UP' | 'LOOK_UP_THEN_SEND' | 'CANCEL';
  /** For the send, as a time of `Clock.monotonic`. */
  deadline: number;
}

type PurchaseRef = Pick<Attempt, 'id' | 'unitId' | 'channelOrderNo'>;

/** A purchase, and the provider's order for it. */
interface Sale {
  id: string;
  orderNo: string;
}

/**
 * Buys one eSIM per unit. Buying twice is the worst outcome, so a purchase keeps its idempotency
 * key for as long as its outcome is unknown, and gets a new attempt only after a proven failure.
 * If the provider then shows its order after all, `boughtLateAt` records that until the purchase can
 * be reopened, and nothing is bought for the unit meanwhile.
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
    let attempt = await this.claim(purchaseId);
    if (attempt?.next === 'LOOK_UP_THEN_SEND') {
      const order = await this.findOrder(attempt.channelOrderNo);
      if (order) return this.saveFound(attempt, order);
      attempt = await this.claim(purchaseId, { missingAfterSend: attempt.sendCount });
    }
    if (!attempt) return;
    if (attempt.next === 'CANCEL') return this.cancelUnsent(attempt);
    if (attempt.next !== 'SEND') return this.lookUp(attempt);

    const { productCode, channelOrderNo, idempotencyKey, sendCount, deadline } = attempt;
    const order = { productCode, channelOrderNo, idempotencyKey };
    const result = await this.provider.createOrder(order, deadline);
    switch (result.kind) {
      case 'ACCEPTED':
        return this.saveAccepted(attempt, result.providerOrderNo);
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
   * Throws RetryRefusedError when that isn't safe. Asks the provider first whether it has made the
   * order of a failed attempt after all.
   */
  async retryFailed(unitId: string, actorId: string): Promise<string> {
    const { toLookUp } = await nextAttempt(this.db, unitId);
    const { sold, isComplete } = await this.findSold(toLookUp);
    if (sold.length > 0) {
      await this.saveLatePurchases(unitId, sold);
      throw new RetryRefusedError('ALREADY_BOUGHT');
    }
    if (!isComplete) throw new RetryRefusedError('TRY_AGAIN_LATER');
    const lookedUp = new Set(toLookUp.map((purchase) => purchase.id));

    const { purchaseId, attemptNo } = await this.db.runInTransaction(async (tx) => {
      const orderId = (await orderOfUnit(tx, unitId))!;
      await lockOrders(tx, [orderId]);
      await lockUnits(tx, [unitId]);
      const { attemptNo, channelOrderNo, costUsd, ...next } = await nextAttempt(tx, unitId);
      if (next.toLookUp.some((purchase) => !lookedUp.has(purchase.id))) {
        throw new RetryRefusedError('TRY_AGAIN_LATER');
      }

      const { id: purchaseId } = await tx.esimPurchase.create({
        data: {
          unitId,
          attemptNo,
          idempotencyKey: randomUUID(),
          channelOrderNo,
          costUsd,
        },
        select: { id: true },
      });
      await tx.esimUnit.update({ where: { id: unitId }, data: { status: 'PENDING' } });
      await refreshOrder(tx, orderId);
      await this.outbox.add(tx, [{ type: 'purchase.requested', entityId: purchaseId }]);
      return { purchaseId, attemptNo };
    });
    this.logger.log({ actorId, unitId, purchaseId, attemptNo }, 'Buying again after a failure');
    return purchaseId;
  }

  /**
   * Null when there is nothing to do. Otherwise the send is on record before it is made, so a
   * crash can only lead to another send with the same key. `missingAfterSend` says that the provider
   * was just asked and has no such order, and what the send count was before that.
   */
  private claim(
    purchaseId: string,
    { missingAfterSend }: { missingAfterSend?: number } = {},
  ): Promise<Attempt | null> {
    const deadline = this.clock.monotonic() + SEND_WITHIN_MS;
    return this.db.runInTransaction(async (tx) => {
      const found = await tx.esimPurchase.findUnique({
        where: { id: purchaseId },
        select: { unitId: true },
      });
      if (!found) return null;
      await lockUnits(tx, [found.unitId]);
      const attempts = await lockUnitPurchases(tx, found.unitId);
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
      const unsent = { ...purchase, productCode, deadline };
      // Not cancelled here: that can reopen another purchase, which needs the order's lock first.
      if (isNew && isCovered(purchase, attempts)) return { ...unsent, next: 'CANCEL' };
      const isClaimable = unit.status === (isNew ? 'PENDING' : 'PURCHASING') && !unit.deliveryHold;
      if (isNew && !isClaimable) {
        if (unit.status !== 'PENDING' && unit.status !== 'CANCELLED') {
          this.logger.warn(`Purchase ${purchaseId} was never sent, but its unit is ${unit.status}`);
        }
        return null;
      }
      const mayResend = purchase.failureCode === null && !attempts.some((each) => each.boughtLateAt);
      if (!isClaimable || !mayResend) return { ...unsent, next: 'LOOK_UP' };

      const now = await this.clock.now(tx);
      const { lastSentAt } = purchase;
      const isKeyOld = lastSentAt && now.getTime() - lastSentAt.getTime() > TRUST_KEY_FOR_MS;
      if (isKeyOld && purchase.sendCount !== missingAfterSend) {
        return { ...unsent, next: 'LOOK_UP_THEN_SEND' };
      }

      const sent = { sendCount: purchase.sendCount + 1, lastSentAt: now };
      await tx.esimUnit.update({ where: { id: found.unitId }, data: { status: 'PURCHASING' } });
      await tx.esimPurchase.update({
        where: { id: purchaseId },
        data: { ...sent, status: 'SUBMITTED', submittedAt: submittedAt ?? sent.lastSentAt },
      });
      return { ...unsent, ...sent, next: 'SEND' };
    });
  }

  private async lookUp(attempt: Attempt): Promise<void> {
    const { channelOrderNo, lastSentAt, failureCode } = attempt;
    const lookedUpAt = await this.clock.now(this.db);
    const order = await this.findOrder(channelOrderNo);
    if (order) return this.saveFound(attempt, order);

    const isMissing =
      lastSentAt && lookedUpAt.getTime() - lastSentAt.getTime() >= MISSING_AFTER_MS;
    if (isMissing && (await this.fail(attempt, failureCode ?? NOT_FOUND))) return;
    throw new RetryLater(LOOK_UP_EVERY_MS, 'the provider has no such order yet');
  }

  /** Null only when the provider says it has no such order. */
  private async findOrder(channelOrderNo: string): Promise<ProviderOrder | null> {
    try {
      return await this.provider.findOrder(channelOrderNo);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      throw new RetryLater(LOOK_UP_EVERY_MS, error.message);
    }
  }

  /**
   * Which of these purchases the provider has sold. It asks about one after another, and stops at
   * the first lookup that fails: `isComplete` is false then.
   */
  private async findSold(
    [purchase, ...rest]: PurchaseRef[],
    sold: Sale[] = [],
  ): Promise<{ sold: Sale[]; isComplete: boolean }> {
    if (!purchase) return { sold, isComplete: true };
    let order: ProviderOrder | null;
    try {
      order = await this.provider.findOrder(purchase.channelOrderNo);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      return { sold, isComplete: false };
    }
    const isSold = order !== null && isUsable(order);
    return this.findSold(
      rest,
      isSold ? [...sold, { id: purchase.id, orderNo: order!.orderNo }] : sold,
    );
  }

  private async saveFound(purchase: PurchaseRef, order: ProviderOrder): Promise<void> {
    if (await this.saveOrderNo(purchase.id, order.orderNo)) return;
    if (isUsable(order)) {
      return this.saveLatePurchases(purchase.unitId, [{ id: purchase.id, orderNo: order.orderNo }]);
    }
    return this.saveNotBought(purchase, order.orderNo);
  }

  private async saveAccepted(purchase: PurchaseRef, providerOrderNo: string): Promise<void> {
    const { id } = purchase;
    if (await this.saveOrderNo(id, providerOrderNo)) return;
    const { status, providerOrderNo: known } = await this.db.esimPurchase.findUniqueOrThrow({
      where: { id },
      select: { status: true, providerOrderNo: true },
    });
    if (status !== 'FAILED') return;
    // Either we gave up too early, or the webhook has already reported that the accepted order
    // couldn't be issued. The provider knows which.
    const order = await this.provider.findOrder(purchase.channelOrderNo).catch((error: unknown) => {
      if (error instanceof ProviderError) return null;
      throw error;
    });
    if (order) return this.saveFound(purchase, order);
    // Without an answer the reply is proof enough, unless a webhook has brought the number.
    if (known !== null) return;
    await this.saveLatePurchases(purchase.unitId, [{ id, orderNo: providerOrderNo }]);
  }

  /**
   * False if it has a number already, or is marked as failed. Leaves the status alone: the webhook
   * may have come first and resolved the purchase.
   */
  private async saveOrderNo(purchaseId: string, providerOrderNo: string): Promise<boolean> {
    const saved = await this.db.$executeRaw`
      UPDATE "EsimPurchase" SET "providerOrderNo" = ${providerOrderNo},
        "failureCode" = CASE WHEN status = 'SUBMITTED' THEN NULL ELSE "failureCode" END,
        "updatedAt" = now()
      WHERE id = ${purchaseId}::uuid AND "providerOrderNo" IS NULL AND status <> 'FAILED'`;
    return saved === 1;
  }

  /** The provider has sold the eSIMs of these purchases, which are marked as failed. */
  private async saveLatePurchases(unitId: string, sales: Sale[]): Promise<void> {
    const saved = await this.inLockedUnit(unitId, async (tx, orderId, attempts) => {
      // The others are resolved, or someone else has saved the same proof.
      const open = new Set(
        attempts.filter((a) => a.status === 'FAILED' && !a.boughtLateAt).map((a) => a.id),
      );
      const news = sales.filter((sale) => open.has(sale.id));
      if (news.length === 0) return null;
      const now = await this.clock.now(tx);
      await tx.$executeRaw`
        UPDATE "EsimPurchase" p SET "providerOrderNo" = sale.order_no,
          "boughtLateAt" = ${now}::timestamptz, "updatedAt" = now()
        FROM unnest(
          ${news.map((sale) => sale.id)}::uuid[], ${news.map((sale) => sale.orderNo)}::text[]
        ) AS sale(id, order_no)
        WHERE p.id = sale.id`;
      const reopened = await this.reopenLatePurchase(tx, orderId, unitId, now);
      const isSpare = !reopened || news.length > 1;
      if (isSpare) await refreshOrder(tx, orderId, ['LATE_PURCHASE']);
      return { ids: news.map((sale) => sale.id).join(', '), reopened, isSpare };
    });
    if (!saved) return;
    const what = `Failed purchases that the provider sold after all: ${saved.ids}`;
    if (saved.isSpare) this.logger.error(`${what}. The unit may get more than one eSIM`);
    if (saved.reopened) this.logger.warn(`${what}: reopened`);
  }

  /** The provider has the order of a purchase that is marked as failed, but couldn't issue it. */
  private async saveNotBought({ id, unitId }: PurchaseRef, providerOrderNo: string): Promise<void> {
    await this.inLockedUnit(unitId, async (tx, orderId) => {
      const { count } = await tx.esimPurchase.updateMany({
        where: { id, status: 'FAILED' },
        data: { providerOrderNo, boughtLateAt: null },
      });
      if (count > 0) await refreshOrder(tx, orderId);
    });
  }

  /**
   * Cancels an attempt that was never sent, because the unit may have an eSIM from another. If that
   * has changed since the claim, the attempt is still needed, and has to run again.
   */
  private async cancelUnsent({ id, unitId }: PurchaseRef): Promise<void> {
    const isNeeded = await this.inLockedUnit(unitId, async (tx, orderId, attempts) => {
      const purchase = attempts.find((attempt) => attempt.id === id)!;
      if (purchase.status !== 'CREATED') return false;
      if (!isCovered(purchase, attempts)) return true;
      const now = await this.clock.now(tx);
      await tx.esimPurchase.update({
        where: { id },
        data: { status: 'CANCELLED', resolvedAt: now },
      });
      await this.reopenLatePurchase(tx, orderId, unitId, now);
      return false;
    });
    if (isNeeded) throw new RetryLater(FIRST_RETRY_MS, 'no other attempt has an eSIM any more');
    this.logger.warn(`Purchase ${id} was not sent, because another attempt may have an eSIM`);
  }

  /**
   * Goes on with a failed purchase that the provider sold after all, so that its eSIM is used. An
   * attempt that was never sent gives way. False if there is no such purchase, or if another
   * attempt was sent and is not failed. The caller has locked the order, the unit and its purchases.
   */
  private async reopenLatePurchase(
    tx: Tx,
    orderId: string,
    unitId: string,
    now: Date,
  ): Promise<boolean> {
    const attempts = await tx.esimPurchase.findMany({
      where: { unitId },
      orderBy: { attemptNo: 'asc' },
    });
    const late = attempts.find((attempt) => attempt.boughtLateAt);
    if (!late || attempts.some(isSentAndLive)) return false;
    // First, as a unit can't have two live purchases.
    await tx.esimPurchase.updateMany({
      where: { unitId, status: 'CREATED' },
      data: { status: 'CANCELLED', resolvedAt: now },
    });
    await tx.esimPurchase.update({
      where: { id: late.id },
      data: { status: 'SUBMITTED', failureCode: null, resolvedAt: null, boughtLateAt: null },
    });
    await tx.esimUnit.updateMany({
      where: { id: unitId, status: { notIn: ['CANCELLED', 'REFUNDED'] } },
      data: { status: 'PURCHASING' },
    });
    await refreshOrder(tx, orderId);
    await this.outbox.add(tx, [{ type: 'finance.stale', entityId: orderId }]);
    return true;
  }

  /** Runs `work` in a transaction that has locked the unit's order, the unit and its purchases. */
  private inLockedUnit<T>(
    unitId: string,
    work: (tx: Tx, orderId: string, attempts: EsimPurchase[]) => Promise<T>,
  ): Promise<T> {
    return this.db.runInTransaction(async (tx) => {
      const orderId = (await orderOfUnit(tx, unitId))!;
      await lockOrders(tx, [orderId]);
      await lockUnits(tx, [unitId]);
      return work(tx, orderId, await lockUnitPurchases(tx, unitId));
    });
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
    const failed = await this.inLockedUnit(unitId, async (tx, orderId) => {
      const now = await this.clock.now(tx);
      const updated = await tx.$executeRaw`
        UPDATE "EsimPurchase" SET status = 'FAILED', "failureCode" = ${code},
          "resolvedAt" = ${now}::timestamptz, "updatedAt" = now()
        WHERE id = ${id}::uuid AND status = 'SUBMITTED' AND "providerOrderNo" IS NULL
          AND "sendCount" = ${sendCount}`;
      if (updated === 0) return false;
      // The unit then has an eSIM coming after all.
      if (await this.reopenLatePurchase(tx, orderId, unitId, now)) return true;
      await tx.esimUnit.updateMany({
        where: { id: unitId, status: { notIn: ['CANCELLED', 'REFUNDED'] } },
        data: { status: 'FAILED' },
      });
      await refreshOrder(tx, orderId, ['PURCHASE_FAILED']);
      await this.outbox.add(tx, [{ type: 'finance.stale', entityId: orderId }]);
      return true;
    });
    if (failed) this.logger.warn(`Purchase ${id} failed: ${code}`);
    return failed;
  }
}

/** It has bought an eSIM, or may still do so. */
const isSentAndLive = ({ status }: EsimPurchase) => status === 'SUBMITTED' || status === 'SUCCEEDED';

/** Whether the unit has an eSIM from another attempt than `purchase`, or may get one. */
const isCovered = ({ id }: { id: string }, attempts: EsimPurchase[]) =>
  attempts.some((each) => each.id !== id && (each.boughtLateAt !== null || isSentAndLive(each)));

/** The provider shows an order that it couldn't issue, and didn't charge for, as failed. */
const isUsable = (order: ProviderOrder) => order.profileStatus !== 'failed';

/**
 * What comes after the unit's failed attempts. Throws RetryRefusedError if nothing may. `toLookUp`
 * are the failed ones to ask the provider about first, the oldest first.
 */
async function nextAttempt(tx: Tx, unitId: string) {
  const unit = await tx.esimUnit.findUnique({
    where: { id: unitId },
    select: {
      status: true,
      deliveryHold: true,
      orderItem: { select: { product: { select: { netPriceUsd: true } } } },
      purchases: { orderBy: { attemptNo: 'desc' } },
    },
  });
  if (!unit) throw new RetryRefusedError('UNIT_NOT_FOUND');
  // A cancelled attempt was never sent, and says nothing. It only keeps its number.
  const latest = unit.purchases.find((purchase) => purchase.status !== 'CANCELLED');
  if (unit.purchases.some((purchase) => purchase.boughtLateAt)) {
    throw new RetryRefusedError('ALREADY_BOUGHT');
  }
  if (unit.deliveryHold) throw new RetryRefusedError('UNIT_ON_HOLD');
  if (unit.status !== 'FAILED') throw new RetryRefusedError('UNIT_NOT_FAILED');
  if (latest?.status !== 'FAILED') throw new RetryRefusedError('PURCHASE_NOT_FAILED');

  const attemptNo = unit.purchases[0]!.attemptNo + 1;
  const channelOrderNo = latest.channelOrderNo.replace(/-A\d+$/, `-A${attemptNo}`);
  if (channelOrderNo.length > MAX_CHANNEL_ORDER_NO) {
    throw new RetryRefusedError('ORDER_NUMBER_TOO_LONG');
  }
  // A failed one with an order number, but without late proof, is one that the provider reported as
  // failed itself. The latest is asked about even so: its order decides whether we buy again.
  const toLookUp = unit.purchases
    .filter((each) => each.status === 'FAILED')
    .filter((each) => each.id === latest.id || each.providerOrderNo === null)
    .reverse();
  return { toLookUp, attemptNo, channelOrderNo, costUsd: unit.orderItem.product!.netPriceUsd };
}

/** Saves the order's status, with `add` and without the reasons that no longer hold. */
async function refreshOrder(tx: Tx, orderId: string, add: AttentionReason[] = []): Promise<void> {
  const ofOrder = { orderItem: { orderId } };
  const failedUnits = await tx.esimUnit.count({ where: { ...ofOrder, status: 'FAILED' } });
  const latePurchases = await tx.esimPurchase.count({
    where: { unit: ofOrder, boughtLateAt: { not: null } },
  });
  const remove: AttentionReason[] = [];
  if (failedUnits === 0) remove.push('PURCHASE_FAILED');
  if (latePurchases === 0) remove.push('LATE_PURCHASE');
  await refreshOrderStatus(tx, orderId, { add, remove });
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
