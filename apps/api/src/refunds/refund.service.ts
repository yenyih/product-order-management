import type { Channel } from '@esim/domain';
import { HttpStatus, Injectable, Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AuditService } from '../audit/audit.service.js';
import type { NormalisedRefund } from '../channels/channel-adapter.js';
import { Clock, ClockModule } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import type { Refund } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import { check, notFound } from '../http/refusal.js';
import type { NewReason } from '../orders/order-status.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { applyReport } from './marketplace-report.js';
import { issuedPurchase, type RefundState } from './refund-order.js';
import {
  freeUnits,
  isMoreThan,
  isOurs,
  itemOf,
  linesOf,
  refuseApproving,
  refuseConfirming,
  refuseLineCredit,
  refusePaying,
  refuseRejecting,
  refuseSpareCredit,
  unitOf,
} from './refund-rules.js';
import {
  RefundKeyTakenError,
  RefundWork,
  type SavedRefunds,
  type WorkServices,
} from './refund-work.js';

export interface WebsiteRequest {
  /** Makes a repeat of the request safe. */
  requestKey: string;
  unitIds: string[];
  reason: string;
}

/** An amount in text, such as "17.28". */
export interface ApprovedLine {
  unitId: string;
  buyerRefundMyr: string;
}

/** The refund is about an order that isn't stored. */
export class UnknownOrderError extends Error {
  override name = 'UnknownOrderError';
}

const refusal = (code: string, message: string, details?: unknown) =>
  new ApiError(HttpStatus.CONFLICT, { code, message, ...(details !== undefined && { details }) });

const REFUND_NOT_FOUND = { code: 'REFUND_NOT_FOUND', message: 'No such refund' };
const ORDER_NOT_FOUND = { code: 'ORDER_NOT_FOUND', message: 'No such order' };
const KEY_USED = () =>
  refusal('REQUEST_KEY_USED', 'A refund with this requestKey and different content already exists');

/**
 * Everything that happens to refunds. Each method locks the order first and then decides, so of a
 * refund and a purchase, a delivery, a cancellation or another refund, one sees the other's work.
 * No provider or marketplace is asked here.
 */
@Injectable()
export class RefundService {
  private readonly services: WorkServices;

  constructor(
    private readonly db: PrismaService,
    outbox: OutboxService,
    audit: AuditService,
    clock: Clock,
  ) {
    this.services = { outbox, audit, clock };
  }

  // ---------------------------------------------------------------- Requests

  /**
   * `orderId` is the website's. The same request gives the same refund, as often as it comes.
   * Throws ApiError.
   */
  requestFromWebsite(orderId: string, request: WebsiteRequest): Promise<Refund> {
    const { requestKey, unitIds, reason } = request;
    return this.db.runInTransaction(async (tx) => {
      const found = await tx.order.findUnique({
        where: { channel_externalOrderId: { channel: 'WEBSITE', externalOrderId: orderId } },
        select: { id: true },
      });
      if (!found) throw notFound(ORDER_NOT_FOUND);
      const work = (await RefundWork.start(tx, this.services, found.id, null))!;
      const { order } = work;

      const earlier = await tx.refund.findUnique({
        where: { requestKey },
        include: { lines: { select: { unitId: true } } },
      });
      if (earlier) {
        const { lines, ...refund } = earlier;
        const before = lines.map(({ unitId }) => unitId).sort();
        const isSame =
          refund.orderId === order.id &&
          refund.reason === reason &&
          JSON.stringify(before) === JSON.stringify([...unitIds].sort());
        if (!isSame) throw KEY_USED();
        return refund;
      }

      if (!order.paidAt) throw refusal('ORDER_NOT_PAID', 'This order is not paid yet');
      const units = unitIds.map((id) => order.units.find((unit) => unit.id === id));
      if (units.includes(undefined)) {
        throw notFound({ code: 'UNIT_NOT_FOUND', message: 'This order has no such unit' });
      }
      const isFree = (id: string, itemId: string) =>
        freeUnits(order, itemId).some((unit) => unit.id === id);
      const taken = units.filter(
        (unit) => unit!.status === 'REFUNDED' || !isFree(unit!.id, unit!.orderItemId),
      );
      if (taken.length > 0) {
        throw refusal(
          'UNIT_ALREADY_REFUNDED',
          'This unit is refunded, or in an open refund',
          taken.map((unit) => unit!.id),
        );
      }
      const refund = await work.addRefund({ requestKey, reason }).catch((error: unknown) => {
        throw error instanceof RefundKeyTakenError ? KEY_USED() : error;
      });
      await work.addLines(
        refund,
        units.map((unit) => ({
          orderItemId: unit!.orderItemId,
          unitId: unit!.id,
          buyerRefundMyr: null,
        })),
      );
      work.record(refund.id, 'requested', { unitIds });
      return this.finish(tx, work, refund);
    });
  }

  /**
   * Safe to call with the same report any number of times, also at once, and with reports that
   * arrive out of order: `readAt` is when the marketplace was asked. Throws UnknownOrderError. Null
   * if the report doesn't fit the order: nothing is stored then, and staff are told.
   */
  applyMarketplace(
    channel: Channel,
    report: NormalisedRefund,
    readAt?: Date,
  ): Promise<Refund | null> {
    return this.db.runInTransaction(async (tx) => {
      const found = await tx.order.findUnique({
        where: { channel_externalOrderId: { channel, externalOrderId: report.externalOrderId } },
        select: { id: true },
      });
      if (!found) throw new UnknownOrderError('The order of this refund is not stored');
      const work = (await RefundWork.start(tx, this.services, found.id, null))!;
      const { refund, conflict } = await applyReport(work, report, readAt ?? work.now);
      // A refund that is off no longer covers the units of a cancelled order.
      if (work.isChanged) await work.coverCancelled();
      if (work.isChanged || conflict) return this.finish(tx, work, refund, conflict && [conflict]);
      await work.saveReportTimes();
      return readRefund(tx, refund);
    });
  }

  /**
   * After an order or some of its items were cancelled, in the same transaction. Opens a refund for
   * what we had asked the provider for: `unitIds`, and all units that aren't cancelled. Of an item
   * of which only some units were cancelled, as many end as that: see `RefundWork.coverCancelled`.
   * The caller refreshes the order's status, with the codes that follow from what this returns.
   */
  async openForCancellation(tx: Tx, orderId: string, unitIds: string[]): Promise<SavedRefunds> {
    const work = (await RefundWork.start(tx, this.services, orderId, null))!;
    await work.coverCancelled(unitIds);
    return work.saveRefunds();
  }

  // ---------------------------------------------------------------- Decisions by staff

  /**
   * `unitIds` are those that the marketplace's refund is about: as many of each item as it refunds.
   * The item's other units go on.
   */
  confirmUnits(refundId: string, unitIds: string[], actorId: string): Promise<Refund> {
    return this.onRefund(refundId, actorId, async (work, refund) => {
      const { order } = work;
      check(refuseConfirming(order, refund));
      const open = linesOf(order, refund).filter((line) => line.unitId === null);
      const itemIds = [...new Set(open.map(({ orderItemId }) => orderItemId))];
      const picked = itemIds.map((itemId) => ({
        lines: open.filter((line) => line.orderItemId === itemId),
        units: freeUnits(order, itemId).filter(({ id }) => unitIds.includes(id)),
      }));
      const isWhole = picked.every(({ lines, units }) => lines.length === units.length);
      if (!isWhole || new Set(unitIds).size !== open.length) {
        throw refusal(
          'UNITS_DO_NOT_FIT',
          'Choose as many units of each item as the refund has, and none that another refund names',
          picked.map(({ lines }) => ({ itemId: lines[0]!.orderItemId, units: lines.length })),
        );
      }
      picked.forEach(({ lines, units }) => work.nameUnits(lines, units));
      work.record(refund.id, 'confirm_units', { unitIds });
      // Of a cancelled order, the units that this one isn't about need a refund of their own.
      await work.coverCancelled();
    });
  }

  /**
   * Refunds each unit with what the buyer gets back for it. The marketplace pays the buyer itself,
   * so there that is done with this. `usageUnknown` confirms that no one could find out whether the
   * eSIMs were used.
   */
  approve(
    refundId: string,
    lines: ApprovedLine[],
    actorId: string,
    { usageUnknown = false }: { usageUnknown?: boolean } = {},
  ): Promise<Refund> {
    return this.onRefund(refundId, actorId, async (work, refund) => {
      const { order, now } = work;
      const isDecided = refund.status !== 'REQUESTED' || !isOurs(order, refund);
      if (isDecided) check(refuseApproving(order, refund, { now, usageUnknown }));
      const open = linesOf(order, refund);
      const amounts = new Map(lines.map(({ unitId, buyerRefundMyr }) => [unitId, buyerRefundMyr]));
      const isWhole = open.every((line) => line.unitId !== null && amounts.has(line.unitId));
      if (!isWhole || lines.length !== open.length) {
        throw refusal('LINES_DO_NOT_FIT', 'Give one amount for each unit of this refund, look again');
      }
      const tooMuch = open.filter((line) =>
        isMoreThan(amounts.get(line.unitId!)!, itemOf(order, line).unitPriceMyr),
      );
      if (tooMuch.length > 0) {
        throw refusal(
          'REFUND_EXCEEDS_PAID',
          'This is more than the buyer paid for the unit',
          tooMuch.map(({ unitId }) => unitId),
        );
      }
      check(refuseApproving(order, refund, { now, usageUnknown }));

      for (const line of open) {
        line.buyerRefundMyr = amounts.get(line.unitId!)!;
        // It is decided on what is known now.
        line.usageDueAt = null;
      }
      refund.decidedById = actorId;
      refund.decidedAt = now;
      if (order.channel === 'WEBSITE') {
        refund.status = 'APPROVED';
      } else {
        refund.status = 'BUYER_REFUNDED';
        refund.buyerRefundedAt = now;
      }
      const usage = open.map(({ unitId, usageAtRequest }) => ({ unitId, usageAtRequest }));
      work.record(refund.id, 'approve', { lines, usage, ...(usageUnknown && { usageUnknown }) });
    });
  }

  reject(refundId: string, reason: string, actorId: string): Promise<Refund> {
    return this.onRefund(refundId, actorId, async (work, refund) => {
      check(refuseRejecting(work.order, refund));
      work.drop(linesOf(work.order, refund));
      refund.status = 'REJECTED';
      refund.rejectionReason = reason;
      refund.decidedById = actorId;
      refund.decidedAt = work.now;
      work.record(refund.id, 'reject', { reason });
    });
  }

  /** Staff have paid the buyer of our website. */
  markBuyerRefunded(refundId: string, paymentReference: string, actorId: string): Promise<Refund> {
    return this.onRefund(refundId, actorId, async (work, refund) => {
      check(refusePaying(refund));
      refund.status = 'BUYER_REFUNDED';
      refund.buyerRefundedAt = work.now;
      refund.buyerRefundedById = actorId;
      refund.paymentReference = paymentReference;
      work.record(refund.id, 'buyer_refunded', { paymentReference });
    });
  }

  // ---------------------------------------------------------------- Provider credits

  /** What the provider gave back for the eSIM of this line, also to correct it. */
  async recordCredit(refundLineId: string, amountUsd: string, actorId: string): Promise<Refund> {
    const found = await this.db.refundLine.findUnique({
      where: { id: refundLineId },
      select: { refundId: true },
    });
    if (!found) throw notFound({ code: 'LINE_NOT_FOUND', message: 'No such line' });
    return this.onRefund(found.refundId, actorId, async (work, refund) => {
      const { order } = work;
      const line = order.lines.find(({ id }) => id === refundLineId)!;
      check(refuseLineCredit(order, line));
      const { id: purchaseId, costUsd } = issuedPurchase(unitOf(order, line)!)!;
      checkCredit(amountUsd, costUsd);
      const before = line.providerCreditUsd;
      line.providerCreditUsd = amountUsd;
      line.creditStatus = 'RECORDED';
      line.creditRecordedById = actorId;
      const { unitId } = line;
      work.record(
        refund.id,
        'record_credit',
        { lineId: line.id, unitId, purchaseId, providerCreditUsd: amountUsd },
        { providerCreditUsd: before },
      );
    });
  }

  /** The same for an eSIM that no refund line takes care of. */
  recordSpareCredit(purchaseId: string, amountUsd: string, actorId: string): Promise<void> {
    return this.db.runInTransaction(async (tx) => {
      const found = await tx.esimPurchase.findUnique({
        where: { id: purchaseId },
        select: { unit: { select: { orderItem: { select: { orderId: true } } } } },
      });
      if (!found) throw notFound({ code: 'PURCHASE_NOT_FOUND', message: 'No such purchase' });
      const { orderId } = found.unit.orderItem;
      const work = (await RefundWork.start(tx, this.services, orderId, actorId))!;
      const { units, lines } = work.order;
      const unit = units.find(({ purchases }) => purchases.some(({ id }) => id === purchaseId))!;
      const purchase = unit.purchases.find(({ id }) => id === purchaseId)!;
      const line = lines.find((each) => each.active && each.unitId === unit.id);
      check(refuseSpareCredit({ unit, purchase, line }));
      checkCredit(amountUsd, purchase.costUsd);
      await tx.esimPurchase.update({
        where: { id: purchaseId },
        data: { providerCreditUsd: amountUsd, creditRecordedById: actorId },
      });
      work.record(
        null,
        'record_spare_credit',
        { purchaseId, unitId: unit.id, providerCreditUsd: amountUsd },
        { providerCreditUsd: purchase.providerCreditUsd },
      );
      await work.save();
    });
  }

  /** The provider sold us nothing for this refunded unit after all, so there is no credit to claim. */
  async settleWithoutSale(tx: Tx, orderId: string, unitId: string): Promise<void> {
    const isWaiting = await tx.refundLine.count({
      where: { unitId, active: true, appliedAt: { not: null }, creditStatus: 'PENDING' },
    });
    if (isWaiting === 0) return;
    const work = (await RefundWork.start(tx, this.services, orderId, null))!;
    const line = work.order.lines.find((each) => each.active && each.unitId === unitId)!;
    line.creditStatus = 'NOT_NEEDED';
    work.record(line.refundId, 'no_credit_needed', { lineId: line.id, unitId });
    await work.save();
  }

  // ---------------------------------------------------------------- Shared

  /** Runs `change` on the refund's locked order, and saves what it did. */
  private onRefund(
    refundId: string,
    actorId: string,
    change: (work: RefundWork, refund: RefundState) => Promise<void>,
  ): Promise<Refund> {
    return this.db.runInTransaction(async (tx) => {
      const found = await tx.refund.findUnique({
        where: { id: refundId },
        select: { orderId: true },
      });
      if (!found) throw notFound(REFUND_NOT_FOUND);
      const work = (await RefundWork.start(tx, this.services, found.orderId, actorId))!;
      const refund = work.order.refunds.find(({ id }) => id === refundId);
      // It has become part of another one since.
      if (!refund) throw notFound(REFUND_NOT_FOUND);
      await change(work, refund);
      return this.finish(tx, work, refund);
    });
  }

  private async finish<R extends RefundState | null>(
    tx: Tx,
    work: RefundWork,
    refund: R,
    reasons: NewReason[] = [],
  ): Promise<R extends null ? Refund | null : Refund> {
    await work.save(reasons);
    return (await readRefund(tx, refund)) as R extends null ? Refund | null : Refund;
  }
}

const readRefund = (tx: Tx, refund: RefundState | null) =>
  refund ? tx.refund.findUniqueOrThrow({ where: { id: refund.id } }) : null;

function checkCredit(amountUsd: string, costUsd: string): void {
  if (!isMoreThan(amountUsd, costUsd)) return;
  throw refusal('CREDIT_EXCEEDS_COST', 'This is more than the eSIM cost us');
}

/** Without the provider, so that everything that touches orders can use it. */
@Module({
  imports: [ClockModule, OutboxModule, AuditModule],
  providers: [RefundService],
  exports: [RefundService],
})
export class RefundsModule {}
