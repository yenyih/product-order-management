import { money, toText } from '@esim/domain';
import type { NormalisedRefund } from '../channels/channel-adapter.js';
import { type NewReason, raise } from '../orders/order-status.js';
import type { ItemState, LineState, RefundOrder, RefundState } from './refund-order.js';
import { linesOf, suggestFor } from './refund-rules.js';
import type { RefundWork } from './refund-work.js';

/** What the report says about one item. */
interface Wanted {
  item: ItemState;
  quantity: number;
  amountMyr: string;
}

const isOff = (status: string): status is 'REJECTED' | 'WITHDRAWN' =>
  status === 'REJECTED' || status === 'WITHDRAWN';

/**
 * Brings the order's refunds in line with what the marketplace reports about one of its own. It
 * decides, so nothing waits for approval, but a refund never goes back to an earlier state. Returns
 * null if the report can't be stored, and what to raise if it contradicts what we have.
 */
export async function applyReport(
  work: RefundWork,
  report: NormalisedRefund,
  readAt: Date,
): Promise<{ refund: RefundState | null; conflict?: NewReason }> {
  const { order } = work;
  const { externalRefundId, status } = report;
  const known = order.refunds.find((refund) => refund.externalRefundId === externalRefundId);
  // Another job has read it since, and applied that already.
  if (known?.reportedAt && known.reportedAt > readAt) return { refund: known };
  const conflict = raise('REFUND_CONFLICT', [externalRefundId, status, contentsOf(report)]);

  const wanted = wantedItems(order, report);
  if (!wanted) return { refund: known ?? null, conflict };
  if (known && !isPossible(order, known, status, wanted)) return { refund: known, conflict };
  const isAlreadyOff = known !== undefined && isOff(known.status);
  const isStillOpen = status === 'REQUESTED' && known !== undefined && known.status !== 'REQUESTED';
  if (known && (isAlreadyOff || isStillOpen)) {
    known.reportedAt = readAt;
    return { refund: known };
  }
  if (isOff(status)) {
    const refund = known ?? (await work.addRefund({ ...firstSeen(work, report), status }));
    work.drop(linesOf(order, refund));
    Object.assign(refund, { status, reportedAt: readAt, decidedAt: work.now });
    work.record(refund.id, status.toLowerCase(), {});
    return { refund };
  }

  const missing = wanted.map(({ item, quantity }) => {
    const has = known ? linesOf(order, known).filter((line) => line.orderItemId === item.id) : [];
    return { item, count: Math.max(quantity - has.length, 0) };
  });
  const adopted = missing.flatMap(({ item, count }) => ownLines(order, item, count));
  const added = missing.flatMap(({ item, count }) => {
    const left = count - adopted.filter((line) => line.orderItemId === item.id).length;
    return Array.from({ length: left }, () => item);
  });
  const fits = missing.every(({ item }) => {
    const active = order.lines.filter((line) => line.active && line.orderItemId === item.id);
    return active.length + added.filter((each) => each === item).length <= item.quantity;
  });
  if (!fits) return { refund: known ?? null, conflict };

  const refund = known ?? (await refundFor(work, report, adopted, added.length > 0));
  moveLines(work, refund, adopted);
  await work.addMissingUnits(added.map(({ id }) => id));
  await work.addLines(
    refund,
    added.map(({ id }) => ({ orderItemId: id, unitId: null, buyerRefundMyr: null })),
  );
  if (known) dropRefused(work, refund, wanted, status);
  const before = JSON.stringify(amountsOf(order, refund));
  for (const { item, amountMyr } of wanted) {
    const lines = linesOf(order, refund).filter((line) => line.orderItemId === item.id);
    work.splitAmount(lines, amountMyr);
  }
  refund.reportedAt = readAt;
  if (status === 'REFUNDED' && refund.status === 'REQUESTED') {
    const { now } = work;
    Object.assign(refund, { status: 'BUYER_REFUNDED', buyerRefundedAt: now, decidedAt: now });
    work.record(refund.id, 'buyer_refunded', { lines: amountsOf(order, refund) });
  } else {
    const lines = amountsOf(order, refund);
    if (!known) work.record(refund.id, 'requested', { lines });
    else if (JSON.stringify(lines) !== before) work.record(refund.id, 'amounts_changed', { lines });
  }
  return { refund };
}

const contentsOf = ({ lines }: NormalisedRefund) =>
  lines
    .map((line) => [line.externalLineId, line.quantity, toText(line.amountMyr)] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));

const amountsOf = (order: RefundOrder, refund: RefundState) =>
  linesOf(order, refund).map(({ id, unitId, buyerRefundMyr }) => ({ lineId: id, unitId, buyerRefundMyr }));

/** Null if the report names an item that the order doesn't have. */
function wantedItems({ items }: RefundOrder, { lines }: NormalisedRefund): Wanted[] | null {
  const wanted = new Map<string, Wanted>();
  for (const { externalLineId, quantity, amountMyr } of lines) {
    const item = items.find((each) => each.externalLineId === externalLineId);
    if (!item) return null;
    const before = wanted.get(item.id);
    wanted.set(item.id, {
      item,
      quantity: quantity + (before?.quantity ?? 0),
      amountMyr: toText(money(toText(amountMyr)).plus(money(before?.amountMyr ?? '0'))),
    });
  }
  return [...wanted.values()];
}

/** Whether a refund that we know can go on to what is reported now. */
function isPossible(
  order: RefundOrder,
  known: RefundState,
  status: NormalisedRefund['status'],
  wanted: Wanted[],
): boolean {
  if (isOff(known.status)) return isOff(status);
  const lines = linesOf(order, known);
  if (known.status === 'REQUESTED') return !isOff(status) || !lines.some((l) => l.appliedAt);
  if (status === 'REFUNDED') {
    const isSame = ({ item, quantity }: Wanted) =>
      lines.filter((line) => line.orderItemId === item.id).length === quantity;
    return wanted.every(isSame) && lines.every((l) => wanted.some(({ item }) => item.id === l.orderItemId));
  }
  // We settled it before the marketplace did, as the order was cancelled.
  return status === 'REQUESTED' && known.decidedById !== null;
}

const firstSeen = ({ order }: RefundWork, { externalRefundId }: NormalisedRefund) => ({
  externalRefundId,
  reason: `Reported by ${order.channel === 'SHOPEE' ? 'Shopee' : 'Lazada'}`,
});

/**
 * Up to `count` lines of an item from the refund that we opened when it was cancelled. All its units
 * are off anyway, so if there are more, the least used ones are taken.
 */
function ownLines(order: RefundOrder, item: ItemState, count: number): LineState[] {
  const own = new Set(
    order.refunds.filter((r) => r.externalRefundId === null && r.requestKey === null).map((r) => r.id),
  );
  const lines = order.lines.filter(
    (line) => line.active && line.orderItemId === item.id && own.has(line.refundId),
  );
  const units = order.units.filter(({ id }) => lines.some(({ unitId }) => unitId === id));
  const unitIds = suggestFor(units, count);
  return lines.filter(({ unitId }) => unitIds.includes(unitId!));
}

/**
 * The refund that the report is about. One that we opened ourselves becomes the marketplace's if
 * both are about the same units. Otherwise it is a new one, which takes over what they share.
 */
async function refundFor(
  work: RefundWork,
  report: NormalisedRefund,
  adopted: LineState[],
  hasMore: boolean,
): Promise<RefundState> {
  const { order } = work;
  const { externalRefundId } = report;
  const isWhole = (refund: RefundState) => linesOf(order, refund).every((l) => adopted.includes(l));
  const own = order.refunds.filter(({ id }) => adopted.some(({ refundId }) => refundId === id));
  const same = own.find((r) => isWhole(r) && (r.status === 'REQUESTED' || !hasMore));
  if (same) {
    same.externalRefundId = externalRefundId;
    return same;
  }
  const isApplied =
    adopted.length > 0 &&
    adopted.every((line) => line.appliedAt !== null) &&
    (!hasMore || report.status === 'REFUNDED');
  const { decidedById, decidedAt, buyerRefundedAt } = own[0] ?? {};
  return work.addRefund({
    ...firstSeen(work, report),
    ...(isApplied && { status: 'BUYER_REFUNDED', decidedById, decidedAt, buyerRefundedAt }),
  });
}

function moveLines(work: RefundWork, refund: RefundState, lines: LineState[]): void {
  const { order } = work;
  const sources = order.refunds.filter(
    ({ id }) => id !== refund.id && lines.some(({ refundId }) => refundId === id),
  );
  lines.forEach((line) => (line.refundId = refund.id));
  if (lines.length > 0) {
    const from = [...sources.map(({ id }) => id)];
    work.record(refund.id, 'joined', { from, lineIds: lines.map(({ id }) => id) });
  }
  sources.filter((each) => linesOf(order, each).length === 0).forEach((each) => work.removeEmpty(each));
}

/**
 * The marketplace reports fewer units of an item than before. An item it doesn't name at all was
 * refused if the money went back for others, and may still be open before that.
 */
function dropRefused(
  work: RefundWork,
  refund: RefundState,
  wanted: Wanted[],
  status: NormalisedRefund['status'],
): void {
  const { order } = work;
  const refused = order.items.flatMap((item) => {
    const quantity = wanted.find((each) => each.item.id === item.id)?.quantity;
    if (quantity === undefined && status !== 'REFUNDED') return [];
    return linesOf(order, refund)
      .filter((line) => line.orderItemId === item.id && !line.appliedAt)
      .sort((a, b) => Number(b.unitId !== null) - Number(a.unitId !== null))
      .slice(quantity ?? 0);
  });
  if (refused.length === 0) return;
  work.drop(refused);
  work.record(refund.id, 'lines_dropped', { lineIds: refused.map(({ id }) => id) });
}
