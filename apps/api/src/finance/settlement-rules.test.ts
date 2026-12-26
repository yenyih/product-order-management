import { describe, expect, it } from 'vitest';
import {
  DAY_MS,
  firstReadAt,
  isFigureFinal,
  isLastRead,
  nextReadAfter,
  postedBy,
  type SettledOrder,
  settledOrderOf,
  type SettlementRead,
} from './settlement-rules.js';

const START = new Date('2026-01-01T00:00:00Z');
const day = (days: number) => new Date(START.getTime() + days * DAY_MS);
const almost = (days: number) => new Date(day(days).getTime() - 1);

const order = (data: Partial<SettledOrder> = {}): SettledOrder => ({
  channel: 'SHOPEE',
  orderedAt: START,
  refundedAt: null,
  cancelledAt: null,
  isAllCancelled: false,
  ...data,
});
const lazada = (data: Partial<SettledOrder> = {}) => order({ channel: 'LAZADA', ...data });
const cancelled = (days: number) => ({ cancelledAt: day(days), isAllCancelled: true });
/** Everything speaks for this one. */
const read = (startedAt: Date, data: Partial<SettlementRead> = {}): SettlementRead => ({
  startedAt,
  isFinalThere: true,
  hasSkipped: false,
  hasAllItems: true,
  sameTotalSince: START,
  ...data,
});
const open = { isFinalThere: false };

describe('isFigureFinal', () => {
  it.each<[string, SettledOrder, SettlementRead, boolean]>([
    ['the marketplace says so', order(), read(day(1)), true],
    ['it does not', order(), read(day(200), open), false],
    ['an entry was skipped', order(), read(day(1), { hasSkipped: true }), false],
    ['refunded less than 14 days before', order({ refundedAt: day(5) }), read(almost(19)), false],
    ['refunded 14 days before', order({ refundedAt: day(5) }), read(day(19)), true],
    ['refunded long ago, but not final there', order({ refundedAt: day(5) }), read(day(99), open), false],
    ['cancelled less than 14 days before', order(cancelled(5)), read(almost(19)), false],
    ['cancelled 14 days before, whatever they say', order(cancelled(5)), read(day(19), open), true],
    ['cancelled, with a skipped entry', order(cancelled(5)), read(day(19), { hasSkipped: true }), false],
    [
      'cancelled long ago, and refunded less than 14 days before',
      order({ ...cancelled(1), refundedAt: day(9) }),
      read(almost(23), open),
      false,
    ],
    [
      'cancelled and refunded 14 days before',
      order({ ...cancelled(1), refundedAt: day(9) }),
      read(day(23), open),
      true,
    ],
    ['an item was cancelled during the read', order({ cancelledAt: day(5) }), read(day(5)), false],
    ['an item was cancelled less than 14 days before', order({ cancelledAt: day(5) }), read(almost(19)), false],
    ['an item was cancelled 14 days before', order({ cancelledAt: day(5) }), read(day(19)), true],
    ['an item was cancelled, and it is open there', order({ cancelledAt: day(5) }), read(day(60), open), false],
    ['Lazada has had this total for a day', lazada(), read(day(1)), true],
    ['Lazada has had it for less', lazada(), read(almost(1)), false],
    ['Lazada has nothing for an item', lazada(), read(day(9), { hasAllItems: false }), false],
    ['Lazada, cancelled, with a new total', lazada(cancelled(1)), read(day(15), { sameTotalSince: day(15) }), false],
    ['Lazada, cancelled, with an old total', lazada(cancelled(1)), read(day(15), open), true],
    [
      'Shopee has one entry for the whole order, and a new total',
      order(),
      read(day(1), { hasAllItems: false, sameTotalSince: day(1) }),
      true,
    ],
  ])('%s', (_, about, what, expected) => {
    expect(isFigureFinal(about, what)).toBe(expected);
  });
});

describe('when to read', () => {
  it('is daily, but not before a refund or cancellation can be posted', () => {
    expect(nextReadAfter(order(), day(3))).toEqual(day(4));
    expect(nextReadAfter(order(), day(3), 60_000)).toEqual(new Date(day(3).getTime() + 60_000));
    expect(nextReadAfter(order({ refundedAt: day(3) }), day(3))).toEqual(day(17));
    expect(nextReadAfter(order({ refundedAt: day(3), ...cancelled(5) }), day(5))).toEqual(day(19));
    expect(nextReadAfter(order({ refundedAt: day(6), ...cancelled(5) }), day(5))).toEqual(day(20));
    expect(nextReadAfter(order({ refundedAt: day(3) }), day(30))).toEqual(day(31));
    expect(firstReadAt(order(), day(3))).toEqual(day(3));
    expect(firstReadAt(order(cancelled(1)), day(3))).toEqual(day(15));
    // One item is enough.
    expect(postedBy(order({ cancelledAt: day(5) }))).toEqual(day(19));
    expect(postedBy(order())).toBeNull();
  });

  it('ends 120 days after the order, or 30 after the last refund or cancellation', () => {
    expect(isLastRead(order(), almost(120))).toBe(false);
    expect(isLastRead(order(), day(120))).toBe(true);
    expect(isLastRead(order({ refundedAt: day(20) }), day(120))).toBe(true);
    expect(isLastRead(order({ refundedAt: day(100), cancelledAt: day(95) }), almost(130))).toBe(false);
    expect(isLastRead(order({ refundedAt: day(95), cancelledAt: day(100) }), day(130))).toBe(true);
  });
});

it('finds the last cancellation of an order and its items', () => {
  const of = (cancelledAt: Date | null, ...items: (Date | null)[]) => {
    const about = { channel: 'SHOPEE' as const, orderedAt: START, cancelledAt };
    const found = settledOrderOf({ ...about, items: items.map((at) => ({ cancelledAt: at })) }, null);
    return [found.cancelledAt, found.isAllCancelled];
  };
  expect(of(null, null, null)).toEqual([null, false]);
  expect(of(null, day(1), null)).toEqual([day(1), false]);
  expect(of(null, day(1), day(3))).toEqual([day(3), true]);
  expect(of(day(5), day(1), null)).toEqual([day(5), true]);
  expect(of(null)).toEqual([null, false]);
});
