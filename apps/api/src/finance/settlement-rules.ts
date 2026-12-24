import type { Channel } from '../generated/prisma/client.js';

// When the figure of a marketplace counts as final, and when it is read. No I/O here.

export const DAY_MS = 24 * 60 * 60_000;
/**
 * UNCONFIRMED: how long after a refund or cancellation a marketplace may take to show it in its
 * figure. Nothing in a figure says what it contains, so only this time tells.
 */
export const POSTED_WITHIN_MS = 14 * DAY_MS;
/**
 * UNCONFIRMED: Lazada may post the transactions of an order bit by bit, each of them final. Its
 * figure counts once it has stayed the same for this long.
 */
export const SAME_TOTAL_FOR_MS = DAY_MS;
const READ_EVERY_MS = DAY_MS;
/** After the order. */
const GIVE_UP_AFTER_MS = 120 * DAY_MS;
/** After the last refund or cancellation, if that is later. */
const GIVE_UP_AFTER_CHANGE_MS = 30 * DAY_MS;

/** What has happened to an order that its settlement has to show. */
export interface SettledOrder {
  channel: Channel;
  orderedAt: Date;
  /** When the total that buyers were paid back last changed, or may have. */
  refundedAt: Date | null;
  /** When the order or one of its items was last cancelled. */
  cancelledAt: Date | null;
  /** Every item is, with the order or by itself. */
  isAllCancelled: boolean;
}

export interface SettlementRead {
  /** Before the marketplace was asked. */
  startedAt: Date;
  /** The marketplace won't change the figure any more, as far as its adapter can tell. */
  isFinalThere: boolean;
  /** An entry was left out, as another order has it. */
  hasSkipped: boolean;
  /** Each item that isn't cancelled has an entry of its own. */
  hasAllItems: boolean;
  /** The start of the first of the reads, up to this one, that all had this total. */
  sameTotalSince: Date;
}

const after = (date: Date, ms: number) => new Date(date.getTime() + ms);
export const latest = (...dates: (Date | null)[]): Date | null =>
  dates.reduce((last, date) => (last === null || (date !== null && date > last) ? date : last), null);

export function settledOrderOf(
  order: {
    channel: Channel;
    orderedAt: Date;
    cancelledAt: Date | null;
    items: { cancelledAt: Date | null }[];
  },
  refundedAt: Date | null,
): SettledOrder {
  const { channel, orderedAt, items } = order;
  return {
    channel,
    orderedAt,
    refundedAt,
    cancelledAt: latest(order.cancelledAt, ...items.map((item) => item.cancelledAt)),
    isAllCancelled:
      order.cancelledAt !== null ||
      (items.length > 0 && items.every((item) => item.cancelledAt !== null)),
  };
}

/** From when on a figure can be final. Null if nothing has to be posted. */
export function postedBy({ refundedAt, cancelledAt }: SettledOrder): Date | null {
  const changedAt = latest(refundedAt, cancelledAt);
  return changedAt && after(changedAt, POSTED_WITHIN_MS);
}

/** Whether nothing seems to be missing in what a read brought. */
export function isFigureComplete(order: SettledOrder, read: SettlementRead): boolean {
  const { startedAt, isFinalThere, hasSkipped, hasAllItems } = read;
  const earliest = postedBy(order);
  if (hasSkipped || (earliest && startedAt < earliest)) return false;
  // Of a cancelled order the marketplace may never say that its figure is final. The time that has
  // passed says it.
  if (!order.isAllCancelled && !isFinalThere) return false;
  return order.channel !== 'LAZADA' || hasAllItems;
}

/** Whether what a read brought is all that the marketplace will ever pay for the order. */
export function isFigureFinal(order: SettledOrder, read: SettlementRead): boolean {
  if (!isFigureComplete(order, read)) return false;
  if (order.channel !== 'LAZADA') return true;
  return read.startedAt.getTime() - read.sameTotalSince.getTime() >= SAME_TOTAL_FOR_MS;
}

/** A read that starts after this is the last one, unless it brings a complete figure that is new. */
export function isLastRead({ orderedAt, refundedAt, cancelledAt }: SettledOrder, startedAt: Date): boolean {
  const changedAt = latest(refundedAt, cancelledAt);
  const end = latest(
    after(orderedAt, GIVE_UP_AFTER_MS),
    changedAt && after(changedAt, GIVE_UP_AFTER_CHANGE_MS),
  )!;
  return startedAt >= end;
}

/** When to read an order for the first time that has been paid for a while. */
export const firstReadAt = (order: SettledOrder, now: Date): Date => latest(now, postedBy(order))!;

/** When to read again after a read without a final figure. Not while that couldn't be final. */
export const nextReadAfter = (order: SettledOrder, startedAt: Date, delayMs = READ_EVERY_MS): Date =>
  latest(after(startedAt, delayMs), postedBy(order))!;
