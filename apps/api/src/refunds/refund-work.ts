import { allocate, money, toText } from '@esim/domain';
import type { AuditEntry, AuditService } from '../audit/audit.service.js';
import type { Clock } from '../clock.js';
import type { Tx } from '../db/transaction.js';
import { noteRefund } from '../finance/order-settlement.js';
import { forgetFailedTries } from '../fulfilment/deliveries.js';
import { refreshOrder } from '../fulfilment/purchase-attention.js';
import type { Prisma } from '../generated/prisma/client.js';
import { announceFulfilled } from '../orders/fulfilled.js';
import { hasUnknownItem, neverBought } from '../orders/held-units.js';
import type { AttentionReason, NewReason } from '../orders/order-status.js';
import { insertUnits } from '../orders/order-units.js';
import type { OutboxEventInput } from '../outbox/events.js';
import type { OutboxService } from '../outbox/outbox.service.js';
import {
  isEnded,
  isSent,
  issuedPurchase,
  type LineState,
  lockRefundOrder,
  ownPurchase,
  readUnits,
  type RefundOrder,
  type RefundState,
  type UnitState,
} from './refund-order.js';
import {
  cancelledPart,
  freeUnits,
  isForCancellation,
  isOurs,
  isPaid,
  isStanding,
  itemOf,
  linesOf,
  unitOf,
} from './refund-rules.js';

export interface WorkServices {
  outbox: OutboxService;
  audit: AuditService;
  clock: Clock;
}

/** Another order's refund has the same key of the website or the marketplace. */
export class RefundKeyTakenError extends Error {
  override name = 'RefundKeyTakenError';
}

/** What the order's codes about refunds say. */
export interface SavedRefunds {
  isCancellationOpen: boolean;
  needsUnit: boolean;
}

type NewRefund = Omit<Prisma.RefundUncheckedCreateInput, 'orderId' | 'channel'>;
type NewLine = Pick<LineState, 'orderItemId' | 'unitId' | 'buyerRefundMyr'>;

/**
 * Changes the refunds of one locked order. The methods change `order` in memory, and `save` writes
 * what differs, with all that follows from it, in a fixed number of statements.
 */
export class RefundWork {
  /** Each refund, line and unit as it is in the database. */
  private readonly stored = new Map<string, string>();
  private readonly entries: Pick<AuditEntry, 'actorId' | 'action' | 'before' | 'after'>[] = [];
  private readonly emptied: string[] = [];
  /** Whether units were held at the payment, so that nothing was bought for them. */
  private readonly wasUndecided: boolean;
  /** What the buyer had got back for the order before this. */
  private readonly paidBefore: string;
  /** Lines that a job has to ask the provider about. */
  private readonly toAsk = new Set<LineState>();

  private constructor(
    private readonly tx: Tx,
    private readonly services: WorkServices,
    readonly order: RefundOrder,
    readonly now: Date,
    private readonly actorId: string | null,
  ) {
    this.remember([...order.refunds, ...order.lines, ...order.units]);
    this.wasUndecided = neverBought(order).length > 0;
    this.paidBefore = this.paidBack();
  }

  /** Null if there is no such order. `actorId` is null when no member of staff acts. */
  static async start(
    tx: Tx,
    services: WorkServices,
    orderId: string,
    actorId: string | null,
  ): Promise<RefundWork | null> {
    const order = await lockRefundOrder(tx, orderId);
    if (!order) return null;
    return new RefundWork(tx, services, order, await services.clock.now(tx), actorId);
  }

  /**
   * Goes into the audit log when the work is saved, under the order. `actorId` is null for what the
   * code decides by itself, whoever made it do so.
   */
  record(
    refundId: string | null,
    action: string,
    after: object,
    before: object | null = null,
    actorId = this.actorId,
  ): void {
    this.entries.push({
      actorId,
      action: `refund.${action}`,
      before,
      after: refundId === null ? after : { refundId, ...after },
    });
  }

  // ---------------------------------------------------------------- Refunds and lines

  /** Throws RefundKeyTakenError. */
  async addRefund(data: NewRefund): Promise<RefundState> {
    const { id: orderId, channel } = this.order;
    const [refund] = await this.tx.refund.createManyAndReturn({
      data: { ...data, orderId, channel, requestedAt: this.now },
      omit: { orderId: true, channel: true, createdAt: true, updatedAt: true },
      skipDuplicates: true,
    });
    if (!refund) throw new RefundKeyTakenError('Another order has a refund with this key');
    this.remember([refund]);
    this.order.refunds.push(refund);
    return refund;
  }

  /** The caller has made sure that there are units left for them. */
  async addLines(refund: RefundState, lines: NewLine[]): Promise<LineState[]> {
    if (lines.length === 0) return [];
    // A line that is off now still has its unit in the database, and each unit has only one line.
    await this.saveLines();
    const { id: orderId } = this.order;
    const created = await this.tx.refundLine.createManyAndReturn({
      data: lines.map((line) => ({
        ...line,
        refundId: refund.id,
        orderId,
        active: refund.status !== 'REJECTED' && refund.status !== 'WITHDRAWN',
        // Settled once the refund takes its effect.
        creditStatus: 'PENDING' as const,
      })),
      omit: { orderId: true, createdAt: true, updatedAt: true },
    });
    const added = created.map((line) => ({
      ...line,
      buyerRefundMyr: line.buyerRefundMyr && toText(line.buyerRefundMyr),
      providerCreditUsd: null,
    }));
    this.remember(added);
    this.order.lines.push(...added);
    added.forEach((line) => this.askAboutUsage(line));
    return added;
  }

  /** Lines of an item whose SKU we don't know need units too. Nothing can be bought for those. */
  async addMissingUnits(itemIds: string[]): Promise<void> {
    const missing = this.order.items.filter(
      (item) =>
        itemIds.includes(item.id) &&
        !this.order.units.some(({ orderItemId }) => orderItemId === item.id),
    );
    if (missing.length === 0) return;
    const ids = missing.map(({ id }) => id);
    await insertUnits(this.tx, this.order.id, ids);
    const units = await readUnits(this.tx, ids);
    this.remember(units);
    this.order.units.push(...units);
  }

  /** Names the units of lines that were about an item only. The smaller amounts come first. */
  nameUnits(lines: LineState[], units: UnitState[]): void {
    const byAmount = [...lines].sort((a, b) =>
      money(a.buyerRefundMyr ?? '0').comparedTo(money(b.buyerRefundMyr ?? '0')),
    );
    const byIndex = [...units].sort((a, b) => a.unitIndex - b.unitIndex);
    byAmount.forEach((line, index) => {
      line.unitId = byIndex[index]!.id;
      this.askAboutUsage(line);
    });
  }

  /** The lines are only about their item again. What was asked about their units goes too. */
  unnameUnits(lines: LineState[]): void {
    for (const line of lines) {
      Object.assign(line, {
        unitId: null,
        usageAtRequest: 'UNKNOWN',
        usageCheckedAt: null,
        usageDueAt: null,
        profileState: null,
        usedMb: null,
        totalMb: null,
      } satisfies Partial<LineState>);
    }
  }

  /** Splits what the marketplace reports for `count` units of an item, of which these are lines. */
  splitAmount(lines: LineState[], amount: string, count: number): void {
    const inOrder = [...lines].sort(
      (a, b) =>
        (unitOf(this.order, a)?.unitIndex ?? 0) - (unitOf(this.order, b)?.unitIndex ?? 0) ||
        (a.id < b.id ? -1 : 1),
    );
    const parts = allocate(
      money(amount),
      Array.from({ length: count }, () => money('1')),
    );
    inOrder.forEach((line, index) => (line.buyerRefundMyr = toText(parts[index]!)));
  }

  /**
   * Where nothing is left to choose: the lines of one refund are about all units still free, or
   * nothing was bought for any of those.
   */
  private nameForcedUnits(): void {
    for (const { id: itemId } of this.order.items) {
      const lines = this.unnamedLines(itemId);
      const units = freeUnits(this.order, itemId);
      const isOneRefund = new Set(lines.map(({ refundId }) => refundId)).size === 1;
      const isForced =
        lines.length === units.length || units.every(({ status }) => status === 'CANCELLED');
      if (!isOneRefund || !isForced) continue;
      this.nameUnits(lines, units);
      const named = lines.map(({ id, unitId }) => ({ lineId: id, unitId }));
      this.record(lines[0]!.refundId, 'auto_confirm_units', { lines: named }, null, null);
    }
  }

  /**
   * Once a refund stands, its units are never delivered or shown again. What wasn't sent to the
   * provider isn't bought any more. Lines without a unit wait until staff name it.
   */
  private apply(refund: RefundState): void {
    if (!isStanding(refund.status)) return;
    for (const line of linesOf(this.order, refund)) {
      const unit = unitOf(this.order, line);
      if (!unit || line.appliedAt) continue;
      const mayCost = isSent(unit);
      // Its credit may be recorded as a spare eSIM's already.
      const isCredited = ownPurchase(unit)?.providerCreditUsd != null;
      line.appliedAt = this.now;
      line.creditStatus = mayCost && !isCredited ? 'PENDING' : 'NOT_NEEDED';
      unit.status = mayCost ? 'REFUNDED' : 'CANCELLED';
      // One that comes later was never shown to anyone.
      if (issuedPurchase(unit)) {
        line.terminationDueAt = this.now;
        this.toAsk.add(line);
      }
    }
  }

  /** The refund is off: its units may go on. */
  drop(lines: LineState[]): void {
    for (const line of lines) {
      line.active = false;
      line.creditStatus = 'NOT_NEEDED';
      line.usageDueAt = null;
    }
  }

  /** Takes a refund away whose lines have all moved to another one. */
  removeEmpty(refund: RefundState): void {
    this.order.refunds.splice(this.order.refunds.indexOf(refund), 1);
    this.emptied.push(refund.id);
  }

  /**
   * Opens a refund for the units of a cancelled order or item that we had asked the provider for, or
   * adds them to the open one. Leaves out those that a refund names already. `alsoUnitIds` are units
   * that the cancellation has ended. If only a part of an item was cancelled, what nothing was bought
   * for ends here, and the refund doesn't name units of which the buyer may have any.
   */
  async coverCancelled(alsoUnitIds: string[] = []): Promise<void> {
    const { items } = this.order;
    const parts = items.map((item) => ({ item, ...cancelledPart(this.order, item) }));
    parts.forEach(({ alone }) => alone.forEach((unit) => (unit.status = 'CANCELLED')));
    const whole = items
      .filter((item) => item.isCancelled)
      .flatMap((item) => {
        const units = freeUnits(this.order, item.id).filter(
          (unit) => !isEnded(unit) || alsoUnitIds.includes(unit.id),
        );
        // Lines without a unit yet may be about any of them.
        const unnamed = this.unnamedLines(item.id).length;
        return units.slice(0, Math.max(units.length - unnamed, 0));
      });
    const uncovered = [
      ...[...whole, ...parts.flatMap(({ named }) => named)].map(({ id, orderItemId }) => ({
        orderItemId,
        unitId: id,
      })),
      ...parts.flatMap(({ item, unnamed }) =>
        Array.from({ length: unnamed }, () => ({ orderItemId: item.id, unitId: null })),
      ),
    ];
    if (uncovered.length === 0) return;
    const refund =
      this.order.refunds.find((each) => isForCancellation(each) && each.status === 'REQUESTED') ??
      (await this.addRefund({ reason: 'Cancelled after we had asked the provider for the eSIM' }));
    await this.addLines(
      refund,
      uncovered.map((line) => ({
        ...line,
        buyerRefundMyr: items.find((item) => item.id === line.orderItemId)!.unitPriceMyr,
      })),
    );
    const unitIds = uncovered.flatMap(({ unitId }) => unitId ?? []);
    const toConfirm = uncovered.length - unitIds.length;
    const after = { unitIds, ...(toConfirm > 0 && { toConfirm }) };
    this.record(refund.id, 'open_for_cancellation', after, null, null);
  }

  /** Active lines of an item that don't name their unit yet. */
  unnamedLines(itemId: string): LineState[] {
    return this.order.lines.filter(
      (line) => line.active && line.orderItemId === itemId && line.unitId === null,
    );
  }

  // ---------------------------------------------------------------- Saving

  /** Whether there is more to save than that a refund was read again. */
  get isChanged(): boolean {
    const { refunds, lines, units } = this.order;
    const isRefundChanged = refunds.some((refund) => {
      const { reportedAt } = JSON.parse(this.stored.get(refund.id)!) as { reportedAt: unknown };
      return this.stored.get(refund.id) !== JSON.stringify({ ...refund, reportedAt });
    });
    return (
      this.entries.length > 0 || isRefundChanged || [...lines, ...units].some((row) => this.hasChanged(row))
    );
  }

  /** For work that changed nothing else. */
  async saveReportTimes(): Promise<void> {
    await updateRefunds(this.tx, this.order.refunds.filter((refund) => this.hasChanged(refund)));
  }

  /**
   * Saves the refunds, lines and units, and audits it, for a caller that refreshes the order.
   * `isCancellationOpen` is what CANCELLED_AFTER_PURCHASE says: a cancelled unit isn't settled.
   * `needsUnit` is the same for REFUND_NEEDS_UNIT.
   */
  async saveRefunds(): Promise<SavedRefunds & { released: UnitState[] }> {
    const { tx, order } = this;
    this.nameForcedUnits();
    order.refunds.forEach((refund) => this.apply(refund));
    for (const refund of order.refunds) {
      const isDone = linesOf(order, refund).every((line) => line.creditStatus !== 'PENDING');
      if (refund.status === 'BUYER_REFUNDED' && isDone) refund.status = 'CLOSED';
    }
    const released = this.syncHolds();
    await this.saveUnits();
    await updateRefunds(tx, order.refunds.filter((refund) => this.hasChanged(refund)));
    await this.saveLines();
    if (this.emptied.length > 0) {
      await tx.refund.deleteMany({ where: { id: { in: this.emptied } } });
    }
    this.remember(order.refunds);
    if (order.channel !== 'WEBSITE' && this.paidBack() !== this.paidBefore) {
      await noteRefund(tx, order.id, this.now);
    }
    if (this.entries.length > 0) {
      await this.services.audit.record(
        tx,
        this.entries.map((entry) => ({ entity: 'Order', entityId: order.id, ...entry })),
      );
    }
    const refundIds = new Set([...this.toAsk].filter((l) => l.active).map((l) => l.refundId));
    if (refundIds.size > 0) {
      await this.services.outbox.add(
        tx,
        [...refundIds].map((entityId) => ({ type: 'refund.changed', entityId })),
      );
    }
    const needsUnit = order.lines.some((line) => line.active && line.unitId === null);
    return { isCancellationOpen: this.isCancellationOpen(), needsUnit, released };
  }

  /** Saves everything, brings the order up to date, and queues what comes next. */
  async save(add: NewReason[] = []): Promise<void> {
    const { tx, order, services } = this;
    const { isCancellationOpen, needsUnit, released } = await this.saveRefunds();
    if (released.length > 0) await forgetFailedTries(tx, [order.id]);

    const settled: AttentionReason[] = [];
    if (!needsUnit) settled.push('REFUND_NEEDS_UNIT');
    if (!isCancellationOpen) settled.push('CANCELLED_AFTER_PURCHASE');
    if (!order.units.some((unit) => unit.status === 'ISSUED' && !unit.deliveryHold)) {
      settled.push('NO_BUYER_EMAIL', 'DELIVERY_FAILED');
    }
    if (!hasUnknownItem(order)) {
      settled.push('UNKNOWN_SKU');
      if (this.wasUndecided && neverBought(order).length === 0) settled.push('FIRST_SEEN_LATE');
    }
    const reasons = [...add];
    if (needsUnit) reasons.push('REFUND_NEEDS_UNIT');
    if (isCancellationOpen) reasons.push('CANCELLED_AFTER_PURCHASE');
    await refreshOrder(tx, order.id, this.now, reasons, settled);
    await announceFulfilled(tx, services.outbox, order.id);
    await services.outbox.add(tx, [
      { type: 'finance.stale', entityId: order.id },
      ...released.flatMap(nextStep),
    ]);
  }

  /**
   * Puts on hold what the open refunds are about, and releases what none of them is about any more.
   * A line only ever releases units that it has put on hold itself, and none of a cancelled order.
   */
  private syncHolds(): UnitState[] {
    const { lines, units } = this.order;
    const ours = new Set(lines.flatMap(({ heldUnitIds }) => heldUnitIds));
    const holder = new Map<string, LineState>();
    for (const line of lines) {
      line.heldUnitIds = [];
      if (!line.active) continue;
      const wanted = line.unitId
        ? [unitOf(this.order, line)!]
        : freeUnits(this.order, line.orderItemId).filter(({ status }) => status !== 'DELIVERED');
      for (const unit of wanted) {
        if (!isEnded(unit) && !holder.has(unit.id)) holder.set(unit.id, line);
      }
    }
    const released: UnitState[] = [];
    for (const unit of units) {
      const line = holder.get(unit.id);
      if (line && (!unit.deliveryHold || ours.has(unit.id))) {
        unit.deliveryHold = true;
        line.heldUnitIds.push(unit.id);
      } else if (!line && ours.has(unit.id) && !isEnded(unit) && !this.isUnwanted(unit)) {
        unit.deliveryHold = false;
        released.push(unit);
      }
    }
    return released;
  }

  /**
   * Units that lines give up are free before others get them: the unique index is checked row by row,
   * in any order.
   */
  private async saveLines(): Promise<void> {
    const changed = this.order.lines.filter((line) => this.hasChanged(line));
    const givingUp = changed.filter((line) => {
      const before = JSON.parse(this.stored.get(line.id)!) as LineState;
      const isLost = !line.active || line.unitId !== before.unitId;
      return before.active && before.unitId !== null && isLost;
    });
    await updateLines(
      this.tx,
      // An applied line always has a unit, so it is applied with the new one.
      givingUp.map((line) => (line.active ? { ...line, unitId: null, appliedAt: null } : line)),
    );
    const rest = changed.filter((line) => !givingUp.includes(line) || (line.active && line.unitId));
    await updateLines(this.tx, rest);
    this.remember(changed);
  }

  private async saveUnits(): Promise<void> {
    const { tx } = this;
    const changed = this.order.units.filter((unit) => this.hasChanged(unit));
    if (changed.length === 0) return;
    const ended = changed.filter(isEnded).map(({ id }) => id);
    await tx.$executeRaw`
      UPDATE "EsimUnit" u SET status = new.status::"UnitStatus", "deliveryHold" = new.held,
        "updatedAt" = now()
      FROM unnest(
        ${changed.map(({ id }) => id)}::uuid[], ${changed.map(({ status }) => status)}::text[],
        ${changed.map(({ deliveryHold }) => deliveryHold)}::boolean[]
      ) AS new(id, status, held)
      WHERE u.id = new.id`;
    await tx.esimPurchase.updateMany({
      where: { unitId: { in: ended }, status: 'CREATED' },
      data: { status: 'CANCELLED', resolvedAt: this.now },
    });
    this.remember(changed);
  }

  private paidBack(): string {
    const paid = this.order.refunds.filter(({ status }) => isPaid(status));
    const amounts = paid
      .flatMap((refund) => linesOf(this.order, refund))
      .map(({ buyerRefundMyr }) => money(buyerRefundMyr ?? '0'));
    return toText(amounts.reduce((sum, amount) => sum.plus(amount), money('0')));
  }

  private isCancellationOpen(): boolean {
    const { order } = this;
    if (order.units.some((unit) => !isEnded(unit) && this.isUnwanted(unit))) return true;
    return order.refunds
      .filter((refund) => refund.status === 'REQUESTED' && isOurs(order, refund))
      .some(
        (refund) =>
          isForCancellation(refund) ||
          linesOf(order, refund).some((line) => itemOf(order, line).isCancelled),
      );
  }

  private isUnwanted(unit: UnitState): boolean {
    return this.order.items.find(({ id }) => id === unit.orderItemId)!.isCancelled;
  }

  /** A job asks the provider how far the line's eSIM has been used, if there is one. */
  private askAboutUsage(line: LineState): void {
    const unit = line.active ? unitOf(this.order, line) : undefined;
    if (!unit || !issuedPurchase(unit)) return;
    line.usageDueAt = this.now;
    this.toAsk.add(line);
  }

  private remember(rows: { id: string }[]): void {
    rows.forEach((row) => this.stored.set(row.id, JSON.stringify(row)));
  }

  private hasChanged(row: { id: string }): boolean {
    return this.stored.get(row.id) !== JSON.stringify(row);
  }
}

/** What a released unit waits for. A unit without a purchase waits for the payment, or for staff. */
function nextStep(unit: UnitState): OutboxEventInput[] {
  const own = ownPurchase(unit);
  if (!own) return [];
  if (own.status === 'SUCCEEDED') {
    return unit.status === 'ISSUED' ? [{ type: 'esim.issued', entityId: unit.id }] : [];
  }
  // Accepted, so all there is to do is to ask what became of it.
  if (own.providerOrderNo) return [{ type: 'purchase.check', entityId: own.id }];
  return [{ type: 'purchase.requested', entityId: own.id }];
}

/** Everything about them that can change, in one statement. */
async function updateRefunds(tx: Tx, refunds: RefundState[]): Promise<void> {
  if (refunds.length === 0) return;
  await tx.$executeRaw`
    UPDATE "Refund" r SET "externalRefundId" = new."externalRefundId", status = new.status,
      "reportedAt" = new."reportedAt", "decidedById" = new."decidedById",
      "decidedAt" = new."decidedAt", "rejectionReason" = new."rejectionReason",
      "buyerRefundedAt" = new."buyerRefundedAt", "buyerRefundedById" = new."buyerRefundedById",
      "paymentReference" = new."paymentReference", "updatedAt" = now()
    FROM jsonb_to_recordset(${JSON.stringify(refunds)}::jsonb) AS new(
      id uuid, "externalRefundId" text, status "RefundStatus", "reportedAt" timestamptz,
      "decidedById" uuid, "decidedAt" timestamptz, "rejectionReason" text,
      "buyerRefundedAt" timestamptz, "buyerRefundedById" uuid, "paymentReference" text)
    WHERE r.id = new.id`;
}

/** As `updateRefunds`. */
async function updateLines(tx: Tx, lines: LineState[]): Promise<void> {
  if (lines.length === 0) return;
  await tx.$executeRaw`
    UPDATE "RefundLine" l SET "refundId" = new."refundId", "unitId" = new."unitId",
      active = new.active, "heldUnitIds" = new."heldUnitIds", "appliedAt" = new."appliedAt",
      "usageAtRequest" = new."usageAtRequest", "usageCheckedAt" = new."usageCheckedAt",
      "usageDueAt" = new."usageDueAt", "profileState" = new."profileState",
      "usedMb" = new."usedMb", "totalMb" = new."totalMb",
      "terminationDueAt" = new."terminationDueAt", "buyerRefundMyr" = new."buyerRefundMyr",
      "providerCreditUsd" = new."providerCreditUsd", "creditStatus" = new."creditStatus",
      "creditRecordedById" = new."creditRecordedById", "updatedAt" = now()
    FROM jsonb_to_recordset(${JSON.stringify(lines)}::jsonb) AS new(
      id uuid, "refundId" uuid, "unitId" uuid, active boolean, "heldUnitIds" uuid[],
      "appliedAt" timestamptz, "usageAtRequest" "UsageAtRequest", "usageCheckedAt" timestamptz,
      "usageDueAt" timestamptz, "profileState" text, "usedMb" text, "totalMb" text,
      "terminationDueAt" timestamptz, "buyerRefundMyr" numeric,
      "providerCreditUsd" numeric, "creditStatus" "CreditStatus", "creditRecordedById" uuid)
    WHERE l.id = new.id`;
}
