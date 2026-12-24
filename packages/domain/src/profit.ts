import type { Channel } from './limits.js';
import { allocate, type Decimal, money, roundMyr } from './money.js';

export interface FinanceItemInput {
  id: string;
  /** The price of all units that were sold, before the fee and refunds. */
  grossMyr: Decimal;
  costUsd: Decimal;
  creditUsd: Decimal;
  refundMyr: Decimal;
  /** The part of `settlement.netMyr` that names this item. */
  settledMyr?: Decimal;
}

export interface FinanceInput {
  channel: Channel;
  /** 10 is 10%. */
  feePct: Decimal;
  usdMyrRate: Decimal;
  items: FinanceItemInput[];
  /** What the marketplace says it pays for the whole order. `stale`: a refund may be missing in it. */
  settlement: { netMyr: Decimal; final: boolean; stale: boolean } | null;
  /** Whether nothing but the settlement can still change the figures. */
  allResolved: boolean;
}

export interface ItemFinance {
  itemId: string;
  earnedMyr: Decimal;
  costMyr: Decimal;
  providerCreditMyr: Decimal;
  buyerRefundMyr: Decimal;
  profitMyr: Decimal;
  state: 'ESTIMATED' | 'FINAL';
}

const ZERO = money('0');

/** Whether the marketplace's figure replaces the estimate. The website has no such figure. */
export const isSettled = ({ channel, settlement }: Pick<FinanceInput, 'channel' | 'settlement'>) =>
  channel !== 'WEBSITE' && settlement !== null && settlement.final && !settlement.stale;

/**
 * profit = earned - cost + provider credit, for each item. A marketplace's final figure is net of
 * refunds already, so those are only shown then.
 */
export function computeOrderFinance(input: FinanceInput): ItemFinance[] {
  const { channel, feePct, usdMyrRate, items, settlement, allResolved } = input;
  if (items.length === 0) return [];
  const hasFigure = isSettled(input);
  const keptShare = money('100').minus(feePct).dividedBy(100);
  const earned = hasFigure
    ? splitSettlement(items, settlement!.netMyr)
    : items.map((item) => roundMyr(item.grossMyr.times(keptShare)).minus(item.refundMyr));
  const isFinal = allResolved && (channel === 'WEBSITE' || hasFigure);
  return items.map((item, index) => {
    const earnedMyr = earned[index]!;
    const costMyr = roundMyr(item.costUsd.times(usdMyrRate));
    const providerCreditMyr = roundMyr(item.creditUsd.times(usdMyrRate));
    return {
      itemId: item.id,
      earnedMyr,
      costMyr,
      providerCreditMyr,
      buyerRefundMyr: item.refundMyr,
      profitMyr: earnedMyr.minus(costMyr).plus(providerCreditMyr),
      state: isFinal ? 'FINAL' : 'ESTIMATED',
    };
  });
}

/** What names no item is split by what the buyer paid and didn't get back. */
function splitSettlement(items: FinanceItemInput[], netMyr: Decimal): Decimal[] {
  const named = items.map((item) => item.settledMyr ?? ZERO);
  const rest = netMyr.minus(named.reduce((sum, amount) => sum.plus(amount), ZERO));
  const kept = items.map(({ grossMyr, refundMyr }) => {
    const left = grossMyr.minus(refundMyr);
    return left.isNegative() ? ZERO : left;
  });
  const weights = kept.some((left) => !left.isZero()) ? kept : items.map((item) => item.grossMyr);
  return allocate(rest, weights).map((share, index) => share.plus(named[index]!));
}
