import { type DecimalLike, money, toText } from '@esim/domain';
import type { OrderItemFinance } from '../generated/prisma/client.js';
import type { OpenReason } from './finance-rules.js';

// The profit of an order as staff see it, only with the permission profit.view. All of it is what
// was saved, so that it fits together and agrees with the reports.

const AMOUNTS = [
  'earnedMyr',
  'costMyr',
  'providerCreditMyr',
  'buyerRefundMyr',
  'profitMyr',
] as const;
type Amounts = Record<(typeof AMOUNTS)[number], string>;

/** Why the profit is not final yet. */
const EXPLANATIONS: Record<OpenReason, string> = {
  SETTLEMENT_NOT_FINAL:
    'The marketplace has not given its final figure yet. It is asked once a day.',
  SETTLEMENT_STALE:
    'The buyer was refunded or may have been, or something was cancelled. The marketplace may take 14 ' +
    'days to show that in its figure, and is asked after that.',
  SETTLEMENT_GIVEN_UP:
    'The marketplace gave no final figure, and is not asked any more. The profit stays an estimate.',
  SETTLEMENT_NOT_ASKED:
    'The order was placed before go-live, so the marketplace is not asked what it pays. The profit ' +
    'stays an estimate.',
  UNIT_OPEN: 'An eSIM is not delivered, refunded or cancelled yet.',
  PURCHASE_OPEN: 'The outcome of a purchase from the provider is not known yet.',
  UNKNOWN_ITEM: 'We do not know the product of an item, so its cost is missing here.',
  REFUND_OPEN: 'A refund is not decided, or the buyer has not been paid yet.',
  REFUND_NEEDS_UNIT: 'No one has confirmed yet which eSIM a refund is about.',
  REFUND_CONFLICT:
    'The marketplace reported a refund that does not fit the order, and no one has acknowledged it.',
  CREDIT_PENDING: 'The credit of the provider for a refunded eSIM is not recorded yet.',
  SPARE_ESIM: 'A spare eSIM has no credit recorded, and no one has acknowledged it.',
};

/** The rows added up. Each has two decimals already. */
const sumOf = (rows: OrderItemFinance[]): Amounts =>
  Object.fromEntries(
    AMOUNTS.map((name) => [
      name,
      toText(rows.reduce((sum, row) => sum.plus(money(row[name])), money('0'))),
    ]),
  ) as Amounts;

export const itemFinanceView = (row: OrderItemFinance | undefined) =>
  row ? { ...sumOf([row]), state: row.state } : null;

/** Null while nothing is calculated, as for an unpaid order. */
export function orderFinanceView(rows: OrderItemFinance[], usdMyrRate: DecimalLike) {
  const [first] = rows;
  if (!first) return null;
  const rate = usdMyrRate.toString();
  // These are the same for all items: a settlement is about the whole order.
  const { channel, state, computedAt, feePct, settlementReadAt, openReasons } = first;
  return {
    ...sumOf(rows),
    state,
    computedAt,
    /** Where each number comes from. */
    sources: {
      earned: feePct
        ? { from: channel === 'WEBSITE' ? 'PAYMENT' : 'ESTIMATE', feePct: feePct.toString() }
        : { from: 'SETTLEMENT', readAt: settlementReadAt },
      cost: { from: 'PURCHASES', usdMyrRate: rate },
      providerCredit: { from: 'PROVIDER_CREDITS', usdMyrRate: rate },
      /** A settlement is net of refunds already. They are only shown beside it. */
      buyerRefund: { from: 'REFUNDS', isSubtracted: feePct !== null },
      profit: { from: 'EARNED_MINUS_COST_PLUS_CREDIT' },
    },
    waitsFor: openReasons.map((code) => ({ code, explanation: EXPLANATIONS[code as OpenReason] })),
  };
}
