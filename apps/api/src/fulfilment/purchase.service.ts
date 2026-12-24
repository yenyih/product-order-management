import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { MAX_CHANNEL_ORDER_NO } from '../channel-prefix.js';
import { Clock } from '../clock.js';
import { lockOrders, lockPurchases, lockUnits } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import type { EsimPurchase } from '../generated/prisma/client.js';
import { type AttentionReason, refreshOrderStatus } from '../orders/order-status.js';
import { RetryLater } from '../outbox/handlers.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { ProviderClient } from '../provider/provider.client.js';
import { ProviderError, type ProviderOrder, REFUSED_SUBCODES } from '../provider/provider.types.js';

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
 * is wrong, the order is flagged with LATE_PURCHASE once anything shows it.
 */
const MISSING_AFTER_MS = 10 * MINUTE_MS;
/** The failure code when the provider refused nothing, but has no such order. */
const NOT_FOUND = 'NOT_FOUND';
/** The codes with which we mark a purchase as failed. A webhook brings others, mostly. */
const OUR_FAILURE_CODES = [...REFUSED_SUBCODES, NOT_FOUND];

/** Why `retryFailed` did nothing. */
export type RetryRefusal =
  | 'UNIT_NOT_FOUND'
  | 'UNIT_ON_HOLD'
  /** Not failed, or someone else has just started the next attempt. */
  | 'UNIT_NOT_FAILED'
  | 'PURCHASE_NOT_FAILED'
  /** The provider has the order of the failed attempt, so another would buy a second eSIM. */
  | 'ALREADY_BOUGHT'
  /** The provider couldn't be asked about the failed attempt, or a newer attempt has failed. */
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
  next: 'SEND' | 'LOOK_UP' | 'LOOK_UP_THEN_SEND';
  /** For the send, as a time of `Clock.monotonic`. */
  deadline: number;
}

type PurchaseRef = Pick<Attempt, 'id' | 'unitId'>;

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
    let attempt = await this.claim(purchaseId);
    if (attempt?.next === 'LOOK_UP_THEN_SEND') {
      const order = await this.findOrder(attempt.channelOrderNo);
      if (order) return this.saveFound(attempt, order);
      attempt = await this.claim(purchaseId, { isKnownMissing: true });
    }
    if (!attempt) return;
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
   * failed attempt's order after all.
   */
  async retryFailed(unitId: string, actorId: string): Promise<string> {
    const { latest: failed } = await nextAttempt(this.db, unitId);
    const found = await this.findOrder(failed.channelOrderNo).catch((error: unknown) => {
      throw error instanceof RetryLater ? new RetryRefusedError('TRY_AGAIN_LATER') : error;
    });
    if (found && isUsable(found)) {
      await this.saveLate(failed, found.orderNo, () => true);
      throw new RetryRefusedError('ALREADY_BOUGHT');
    }

    const { purchaseId, attemptNo } = await this.db.runInTransaction(async (tx) => {
      const orderId = (await orderOfUnit(tx, unitId))!;
      await lockOrders(tx, [orderId]);
      await lockUnits(tx, [unitId]);
      const { latest, attemptNo, channelOrderNo, costUsd } = await nextAttempt(tx, unitId);
      if (latest.id !== failed.id) throw new RetryRefusedError('TRY_AGAIN_LATER');
      const { providerOrderNo, failureCode } = latest;
      // The lookup may have shown that order as failed. Otherwise the number proves a purchase.
      const isProof = providerOrderNo !== null && providerOrderNo !== found?.orderNo;
      if (isProof && isOurFailure(failureCode)) throw new RetryRefusedError('ALREADY_BOUGHT');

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
   * crash can only lead to another send with the same key. `isKnownMissing` says that the provider
   * has just been asked and has no such order.
   */
  private claim(
    purchaseId: string,
    { isKnownMissing = false } = {},
  ): Promise<Attempt | null> {
    const deadline = this.clock.monotonic() + SEND_WITHIN_MS;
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
      if (isNew && !isClaimable) {
        if (unit.status !== 'PENDING' && unit.status !== 'CANCELLED') {
          this.logger.warn(`Purchase ${purchaseId} was never sent, but its unit is ${unit.status}`);
        }
        return null;
      }
      const unsent = { ...purchase, productCode, deadline };
      if (!isClaimable || purchase.failureCode !== null) return { ...unsent, next: 'LOOK_UP' };

      const now = await this.clock.now(tx);
      const { lastSentAt } = purchase;
      const isKeyOld = lastSentAt && now.getTime() - lastSentAt.getTime() > TRUST_KEY_FOR_MS;
      if (isKeyOld && !isKnownMissing) return { ...unsent, next: 'LOOK_UP_THEN_SEND' };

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

  private saveFound(purchase: PurchaseRef, order: ProviderOrder): Promise<void> {
    return this.saveAccepted(purchase, order.orderNo, isUsable(order));
  }

  /** Leaves the status alone: the webhook may have come first and resolved the purchase. */
  private async saveAccepted(
    purchase: PurchaseRef,
    providerOrderNo: string,
    wasBought = true,
  ): Promise<void> {
    const saved = await this.db.$executeRaw`
      UPDATE "EsimPurchase" SET "providerOrderNo" = ${providerOrderNo},
        "failureCode" = CASE WHEN status = 'SUBMITTED' THEN NULL ELSE "failureCode" END,
        "updatedAt" = now()
      WHERE id = ${purchase.id}::uuid AND "providerOrderNo" IS NULL AND status <> 'FAILED'`;
    if (saved === 1) return;
    // A failure that the webhook reported is no contradiction: the provider accepts first, and
    // then fails to issue. It also brings the order number, or a code that isn't ours.
    await this.saveLate(
      purchase,
      providerOrderNo,
      (before) => wasBought && before.providerOrderNo === null && isOurFailure(before.failureCode),
    );
  }

  /** For a purchase marked as failed: saves its order, and flags it if `isLate` says so. */
  private async saveLate(
    { id, unitId }: PurchaseRef,
    providerOrderNo: string,
    isLate: (before: Pick<EsimPurchase, 'providerOrderNo' | 'failureCode'>) => boolean,
  ): Promise<void> {
    const flagged = await this.db.runInTransaction(async (tx) => {
      const orderId = (await orderOfUnit(tx, unitId))!;
      await lockOrders(tx, [orderId]);
      await lockUnits(tx, [unitId]);
      await lockPurchases(tx, [id]);
      const before = await tx.esimPurchase.findUniqueOrThrow({
        where: { id },
        select: { status: true, providerOrderNo: true, failureCode: true },
      });
      if (before.status !== 'FAILED') return false;
      if (before.providerOrderNo === null) {
        await tx.esimPurchase.update({ where: { id }, data: { providerOrderNo } });
      }
      if (!isLate(before)) return false;
      await refreshOrderStatus(tx, orderId, { add: ['LATE_PURCHASE'] });
      return true;
    });
    if (flagged) this.logger.error(`Purchase ${id} is marked as failed, but the provider sold it`);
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
      const now = await this.clock.now(tx);
      const orderId = (await orderOfUnit(tx, unitId))!;
      await lockOrders(tx, [orderId]);
      await lockUnits(tx, [unitId]);
      const updated = await tx.$executeRaw`
        UPDATE "EsimPurchase" SET status = 'FAILED', "failureCode" = ${code},
          "resolvedAt" = ${now}::timestamptz, "updatedAt" = now()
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

const isOurFailure = (code: string | null) => code !== null && OUR_FAILURE_CODES.includes(code);

/** The provider shows an order that it couldn't issue, and didn't charge for, as failed. */
const isUsable = (order: ProviderOrder) => order.profileStatus !== 'failed';

/** What comes after the unit's failed attempt. Throws RetryRefusedError if nothing may. */
async function nextAttempt(tx: Tx, unitId: string) {
  const unit = await tx.esimUnit.findUnique({
    where: { id: unitId },
    select: {
      status: true,
      deliveryHold: true,
      orderItem: { select: { product: { select: { netPriceUsd: true } } } },
      purchases: { orderBy: { attemptNo: 'desc' }, take: 1 },
    },
  });
  if (!unit) throw new RetryRefusedError('UNIT_NOT_FOUND');
  const [latest] = unit.purchases;
  if (unit.deliveryHold) throw new RetryRefusedError('UNIT_ON_HOLD');
  if (unit.status !== 'FAILED') throw new RetryRefusedError('UNIT_NOT_FAILED');
  if (latest?.status !== 'FAILED') throw new RetryRefusedError('PURCHASE_NOT_FAILED');

  const attemptNo = latest.attemptNo + 1;
  const channelOrderNo = latest.channelOrderNo.replace(/-A\d+$/, `-A${attemptNo}`);
  if (channelOrderNo.length > MAX_CHANNEL_ORDER_NO) {
    throw new RetryRefusedError('ORDER_NUMBER_TOO_LONG');
  }
  return { latest, attemptNo, channelOrderNo, costUsd: unit.orderItem.product!.netPriceUsd };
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
