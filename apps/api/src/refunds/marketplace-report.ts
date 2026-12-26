import { money, toText } from '@esim/domain';
import type { NormalisedRefund } from '../channels/channel-adapter.js';
import { type NewReason, raise } from '../orders/order-status.js';
import type { ItemState, LineState, RefundOrder, RefundState } from './refund-order.js';
import { freeUnits, linesByOrigin, linesOf, suggestFor, unitOf } from './refund-rules.js';
import type { RefundWork } from './refund-work.js';

/** What the report says about one item. */
interface Wanted {
  item: ItemState;
  quantity: number;
  amountMyr: string;
}
/** The units of it that the refund has no line for yet, by where their lines come from. */
interface Part extends Wanted {
  /** Lines of our own refund that an admin has settled. */
  settled: LineState[];
  /** Other lines of our own refund. */
  open: LineState[];
  /** How many more lines it takes. */
  missing: number;
}

const isOff = (status: string): status is 'REJECTED' | 'WITHDRAWN' =>
  status === 'REJECTED' || status === 'WITHDRAWN';

/**
 * Brings the order's refunds in line with what the marketplace reports about one of its own. It
 * decides, so nothing waits for approval, but a refund never goes back to an earlier state. Returns
 * null if the report can't be stored, and what to raise if it contradicts what we have. Units that it
 * had refused and pays for after all are such a contradiction, but are refunded: the buyer has the
 * money.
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
  const isAlreadyOff = isOff(status) && known !== undefined && isOff(known.status);
  const isStillOpen = status === 'REQUESTED' && known !== undefined && known.status !== 'REQUESTED';
  if (known && (isAlreadyOff || isStillOpen)) {
    known.reportedAt = readAt;
    return { refund: known };
  }
  const parts = wanted.map((each) => partOf(order, known, each));
  if (isOff(status)) {
    // What an admin has settled stays so, whatever the marketplace says.
    const isSettled = parts.some(({ settled }) => settled.length > 0);
    const refund = known ?? (await work.addRefund({ ...firstSeen(work, report), status }));
    work.drop(linesOf(order, refund));
    Object.assign(refund, { status, reportedAt: readAt, decidedAt: work.now });
    work.record(refund.id, status.toLowerCase(), {});
    return { refund, ...(isSettled && { conflict }) };
  }

  const added = parts.flatMap(({ item, missing }) => Array.from({ length: missing }, () => item));
  const fits = parts.every(({ item, missing }) => {
    const active = order.lines.filter((line) => line.active && line.orderItemId === item.id);
    return active.length + missing <= item.quantity;
  });
  if (!fits) return { refund: known ?? null, conflict };

  const settled = parts.flatMap((part) => part.settled);
  const open = parts.flatMap((part) => part.open);
  // Only a refund that is paid may have settled lines. Until this one is, those stay in ours, unless
  // it is about nothing else: then it is settled too.
  const isAllSettled = !known && settled.length > 0 && open.length + added.length === 0;
  const adopted = status === 'REFUNDED' || isAllSettled ? [...settled, ...open] : open;
  const isGrowing = adopted.length + added.length > 0;
  const wasRefused = known !== undefined && known.status !== 'REQUESTED' && isGrowing;
  // As if it had come now: its old lines stay off, and it gets new ones.
  if (known && isOff(known.status)) known.status = 'REQUESTED';
  const refund = known ?? (await refundFor(work, report, adopted, isAllSettled));
  const isJoined = adopted.some((line) => line.refundId !== refund.id) || added.length > 0;
  // The credits of the lines that join it may be open. If they aren't, it is closed again.
  if (isJoined && refund.status === 'CLOSED') refund.status = 'BUYER_REFUNDED';
  moveLines(work, refund, adopted);
  await work.addMissingUnits(added.map(({ id }) => id));
  await work.addLines(
    refund,
    added.map(({ id }) => ({ orderItemId: id, unitId: null, buyerRefundMyr: null })),
  );
  if (known) dropRefused(work, refund, wanted, status);
  const before = JSON.stringify(amountsOf(order, refund));
  for (const { item, amountMyr, settled: own } of parts) {
    const lines = linesOf(order, refund).filter((line) => line.orderItemId === item.id);
    // The amount is also for the lines that stay in our refund, which keep their own.
    const elsewhere = own.filter((line) => line.refundId !== refund.id).length;
    work.splitAmount(lines, amountMyr, lines.length + elsewhere);
  }
  // The marketplace may have paid for what we settled, and not for the units that we take it for. Of
  // a refund that it paid before, only new units count. One that an admin settled doesn't say if it
  // was, but the same report is flagged only once.
  const isNewlyPaid =
    status === 'REFUNDED' && (refund.status === 'REQUESTED' || refund.decidedById !== null || isGrowing);
  const isUnsure =
    isNewlyPaid &&
    wanted.some(({ item }) =>
      // Of an item that goes on, it may be the cancelled units that it pays for.
      linesByOrigin(order, item.id).own.some((line) => line.appliedAt || !item.isCancelled),
    );
  refund.reportedAt = readAt;
  if (status === 'REFUNDED' && refund.status === 'REQUESTED') {
    const { now } = work;
    Object.assign(refund, { status: 'BUYER_REFUNDED', buyerRefundedAt: now, decidedAt: now });
    work.record(refund.id, 'buyer_refunded', { lines: amountsOf(order, refund) });
  } else {
    const lines = amountsOf(order, refund);
    if (!known) work.record(refund.id, 'requested', { lines });
    else if (wasRefused) work.record(refund.id, 'lines_added', { lines });
    else if (JSON.stringify(lines) !== before) work.record(refund.id, 'amounts_changed', { lines });
  }
  return { refund, ...((wasRefused || isUnsure) && { conflict }) };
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
  if (isOff(known.status)) return status !== 'REQUESTED';
  const lines = linesOf(order, known);
  if (known.status === 'REQUESTED') return true;
  if (status === 'REFUNDED') {
    // It can pay for more than before, but not take back what it has paid.
    return order.items.every(({ id }) => {
      const paid = lines.filter((line) => line.orderItemId === id).length;
      return paid <= (wanted.find(({ item }) => item.id === id)?.quantity ?? 0);
    });
  }
  // We settled it before the marketplace did, as the order was cancelled. It may not ask for more.
  const isAsked = ({ item, quantity }: Wanted) =>
    quantity <= lines.filter((line) => line.orderItemId === item.id).length;
  return status === 'REQUESTED' && known.decidedById !== null && wanted.every(isAsked);
}

const firstSeen = ({ order }: RefundWork, { externalRefundId }: NormalisedRefund) => ({
  externalRefundId,
  reason: `Reported by ${order.channel === 'SHOPEE' ? 'Shopee' : 'Lazada'}`,
});

/**
 * What an admin has settled counts first, as the marketplace may just not know of it yet. If only a
 * part of the item was cancelled, the refund is about units that the buyer still wanted first.
 */
function partOf(order: RefundOrder, known: RefundState | undefined, wanted: Wanted): Part {
  const { item, quantity } = wanted;
  const has = known ? linesOf(order, known).filter((line) => line.orderItemId === item.id) : [];
  const count = Math.max(quantity - has.length, 0);
  const { own, others } = linesByOrigin(order, item.id);
  const stillWanted = item.isCancelled ? 0 : item.quantity - item.cancelledQuantity;
  const fromOwn = Math.max(count - Math.max(stillWanted - others.length, 0), 0);
  const settled = leastUsed(order, own.filter((line) => line.appliedAt !== null), fromOwn);
  const open = leastUsed(
    order,
    own.filter((line) => line.appliedAt === null),
    fromOwn - settled.length,
  );
  return { ...wanted, settled, open, missing: count - settled.length - open.length };
}

/**
 * Up to `count` of the lines. All units of a cancelled item are off, so any of them would do. Those
 * that don't name one yet come first, as nobody has decided anything about them.
 */
function leastUsed(order: RefundOrder, lines: LineState[], count: number): LineState[] {
  const unnamed = lines.filter(({ unitId }) => unitId === null).slice(0, count);
  const units = order.units.filter(({ id }) => lines.some(({ unitId }) => unitId === id));
  const unitIds = suggestFor(units, count - unnamed.length);
  return [...unnamed, ...lines.filter(({ unitId }) => unitId !== null && unitIds.includes(unitId))];
}

/**
 * The refund that the report is about. One that we opened ourselves becomes the marketplace's, with
 * its state, if the marketplace is about all of its units. Otherwise it is a new one, which takes
 * over what they share. `isSettled`: an admin has settled all that the report names.
 */
async function refundFor(
  work: RefundWork,
  report: NormalisedRefund,
  adopted: LineState[],
  isSettled: boolean,
): Promise<RefundState> {
  const { order } = work;
  const own = order.refunds.filter(({ id }) => adopted.some(({ refundId }) => refundId === id));
  const whole = own.filter((refund) => linesOf(order, refund).every((l) => adopted.includes(l)));
  // A settled one first, so that its lines stay in a refund that is paid.
  const same = whole.find(({ status }) => status !== 'REQUESTED') ?? whole[0];
  if (same) {
    same.externalRefundId = report.externalRefundId;
    return same;
  }
  const { decidedById, decidedAt, buyerRefundedAt } = own[0] ?? {};
  return work.addRefund({
    ...firstSeen(work, report),
    ...(isSettled && { status: 'BUYER_REFUNDED', decidedById, decidedAt, buyerRefundedAt }),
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
 * refused if the money went back for others, and may still be open before that. Which of the units it
 * still means, no one has said: the lines that are left don't name theirs any more. Unless none of
 * them was ever bought, as any will do then.
 */
function dropRefused(
  work: RefundWork,
  refund: RefundState,
  wanted: Wanted[],
  status: NormalisedRefund['status'],
): void {
  const { order } = work;
  const refused: LineState[] = [];
  const unclear: LineState[] = [];
  for (const { id: itemId } of order.items) {
    const quantity = wanted.find(({ item }) => item.id === itemId)?.quantity;
    if (quantity === undefined && status !== 'REFUNDED') continue;
    const lines = linesOf(order, refund).filter((line) => line.orderItemId === itemId);
    // Those with a unit first, so that it is kept if any will do.
    const open = lines
      .filter((line) => line.appliedAt === null)
      .sort((a, b) => Number(b.unitId !== null) - Number(a.unitId !== null));
    const left = Math.max((quantity ?? 0) - (lines.length - open.length), 0);
    if (open.length <= left) continue;
    const named = open.filter(({ unitId }) => unitId !== null);
    const meant = [...named.map((line) => unitOf(order, line)!), ...freeUnits(order, itemId)];
    const isClear = meant.every((unit) => unit.status === 'CANCELLED');
    if (!isClear) unclear.push(...named.slice(0, left));
    refused.push(...open.slice(left));
  }
  if (refused.length === 0) return;
  const named = unclear.map(({ id, unitId }) => ({ lineId: id, unitId }));
  work.drop(refused);
  work.unnameUnits(unclear);
  work.record(refund.id, 'lines_dropped', { lineIds: refused.map(({ id }) => id), unnamed: named });
}
