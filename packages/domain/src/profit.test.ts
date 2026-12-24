import { describe, expect, it } from 'vitest';
import { money, toText } from './money.js';
import { computeOrderFinance, type FinanceInput, type FinanceItemInput } from './profit.js';

/** One eSIM of USD 2.88 that sells at MYR 17.28. */
const item = (data: Partial<Record<keyof FinanceItemInput, string>> = {}): FinanceItemInput => ({
  id: data.id ?? 'a',
  grossMyr: money(data.grossMyr ?? '17.28'),
  costUsd: money(data.costUsd ?? '2.88'),
  creditUsd: money(data.creditUsd ?? '0'),
  refundMyr: money(data.refundMyr ?? '0'),
  settledMyr: money(data.settledMyr ?? '0'),
});
const settled = (net: string, data: { final?: boolean; stale?: boolean } = {}) => ({
  netMyr: money(net),
  final: true,
  stale: false,
  ...data,
});
const compute = (data: Partial<FinanceInput> = {}) =>
  computeOrderFinance({
    channel: 'SHOPEE',
    feePct: money('10'),
    usdMyrRate: money('4'),
    items: [item()],
    settlement: null,
    allResolved: true,
    ...data,
  }).map(({ itemId, state, ...amounts }) => ({
    itemId,
    state,
    earned: toText(amounts.earnedMyr),
    cost: toText(amounts.costMyr),
    credit: toText(amounts.providerCreditMyr),
    refund: toText(amounts.buyerRefundMyr),
    profit: toText(amounts.profitMyr),
  }));
/** Three units, one of them refunded. */
const refunded = item({ grossMyr: '51.84', costUsd: '8.64', creditUsd: '2.88', refundMyr: '17.28' });

describe('computeOrderFinance', () => {
  it.each([
    ['1 unit, no settlement', {}, '4.03', 'ESTIMATED'],
    [
      '1 unit, settlement 0, credit USD 1.00',
      { items: [item({ creditUsd: '1.00', refundMyr: '17.28' })], settlement: settled('0') },
      '-7.52',
      'FINAL',
    ],
    ['3 units, one refunded, no settlement', { items: [refunded] }, '6.34', 'ESTIMATED'],
    ['the same, settlement 30.00', { items: [refunded], settlement: settled('30.00') }, '6.96', 'FINAL'],
  ] as const)('%s', (_, data, profit, state) => {
    expect(compute(data as Partial<FinanceInput>)).toMatchObject([{ profit, state }]);
  });

  it('shows the refund beside a final figure without subtracting it again', () => {
    expect(compute({ items: [refunded], settlement: settled('30.00') })).toEqual([
      {
        itemId: 'a',
        state: 'FINAL',
        earned: '30.00',
        cost: '34.56',
        credit: '11.52',
        refund: '17.28',
        profit: '6.96',
      },
    ]);
  });

  it('subtracts refunds from what the website earned, and is final without a settlement', () => {
    const website = { channel: 'WEBSITE', feePct: money('0'), items: [refunded] } as const;
    expect(compute(website)).toMatchObject([
      { earned: '34.56', refund: '17.28', profit: '11.52', state: 'FINAL' },
    ]);
    expect(compute({ ...website, allResolved: false })).toMatchObject([{ state: 'ESTIMATED' }]);
  });

  it.each([
    ['not final', { final: false }],
    ['stale', { stale: true }],
  ])('keeps the estimate while the figure is %s', (_, data) => {
    expect(compute({ settlement: settled('30.00', data) })).toMatchObject([
      { earned: '15.55', profit: '4.03', state: 'ESTIMATED' },
    ]);
  });

  it('uses the final figure while something else is still open', () => {
    expect(compute({ settlement: settled('15.00'), allResolved: false })).toMatchObject([
      { earned: '15.00', state: 'ESTIMATED' },
    ]);
  });

  const items = [item({ id: 'a' }), item({ id: 'b', grossMyr: '34.56', refundMyr: '34.56' })];

  it('splits a figure by price less refunds', () => {
    const earned = (data: Partial<FinanceInput>) => compute(data).map((each) => each.earned);
    expect(earned({ items, settlement: settled('15.55') })).toEqual(['15.55', '0.00']);
    // Nothing is left of either, so by price.
    const both = [item({ id: 'a', refundMyr: '20.00' }), items[1]!];
    expect(earned({ items: both, settlement: settled('-3.00') })).toEqual(['-1.00', '-2.00']);
    const three = ['a', 'b', 'c'].map((id) => item({ id }));
    expect(earned({ items: three, settlement: settled('10.00') })).toEqual(['3.33', '3.33', '3.34']);
  });

  it('gives an item what names it, and splits only the rest', () => {
    const named = [item({ id: 'a', settledMyr: '15.55' }), item({ id: 'b', settledMyr: '-1.00' })];
    expect(compute({ items: named, settlement: settled('14.35') })).toMatchObject([
      { itemId: 'a', earned: '15.45' },
      { itemId: 'b', earned: '-1.10' },
    ]);
  });

  it('cancels the cost exactly with a full credit, at any rate', () => {
    const usdMyrRate = money('4.123457');
    const [only] = compute({ usdMyrRate, items: [item({ costUsd: '8.65', creditUsd: '8.65' })] });
    expect(only!.credit).toBe(only!.cost);
    expect(only!.profit).toBe(only!.earned);
  });

  it('calculates the profit from the rounded parts', () => {
    const usdMyrRate = money('4.4715');
    const data = { usdMyrRate, items: [item({ creditUsd: '1.23', refundMyr: '3.33' })] };
    const [only] = compute(data);
    const sum = money(only!.earned).minus(money(only!.cost)).plus(money(only!.credit));
    expect(only!.profit).toBe(toText(sum));
  });
});
