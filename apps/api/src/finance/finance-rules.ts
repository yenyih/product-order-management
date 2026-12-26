import { type Decimal, type FinanceItemInput, isSettled, money } from '@esim/domain';
import type {
  AttentionFact,
  Channel,
  CreditStatus,
  PurchaseStatus,
  RefundStatus,
  UnitStatus,
} from '../generated/prisma/client.js';
import { endedUnitFact } from '../fulfilment/purchase-attention.js';
import { hasUnknownItem } from '../orders/held-units.js';
import { isEnded } from '../refunds/refund-order.js';
import { cancelledAlone, isStanding, refuseSpareCredit } from '../refunds/refund-rules.js';

// What an order's units, purchases and refunds mean for its profit. Amounts are added up here in
// their own currency, and turned into a profit by computeOrderFinance.

export interface FinanceOrder {
  id: string;
  channel: Channel;
  items: FinanceItem[];
  refunds: { status: RefundStatus }[];
  facts: Pick<AttentionFact, 'code' | 'facts' | 'acknowledgedAt'>[];
  /** The marketplace reported a refund that contradicts ours, and no one has acknowledged that. */
  hasRefundConflict: boolean;
  /** From before go-live. We don't ask the marketplace about those. */
  isBeforeGoLive: boolean;
  settlement: FinanceSettlement | null;
}

export interface FinanceItem {
  id: string;
  productId: string | null;
  /** What the product costs now, for units that still have to be bought. */
  productCostUsd: Decimal | null;
  unitPriceMyr: Decimal;
  quantity: number;
  /** How many of them were cancelled while the others go on. */
  cancelledQuantity: number;
  /** Alone, or with its order. */
  isCancelled: boolean;
  units: FinanceUnit[];
  /** Of refunds that still count. */
  lines: FinanceLine[];
}

interface FinanceUnit {
  id: string;
  status: UnitStatus;
  purchases: FinancePurchase[];
}

export interface FinancePurchase {
  id: string;
  status: PurchaseStatus;
  costUsd: Decimal;
  providerCreditUsd: Decimal | null;
  boughtLateAt: Date | null;
  failureDisprovedAt: Date | null;
}

export interface FinanceLine {
  unitId: string | null;
  refundStatus: RefundStatus;
  /** Of a refund that we opened for what was cancelled. */
  isForCancellation: boolean;
  appliedAt: Date | null;
  buyerRefundMyr: Decimal | null;
  providerCreditUsd: Decimal | null;
  creditStatus: CreditStatus;
}

export interface FinanceSettlement {
  readAt: Date | null;
  nextReadAt: Date | null;
  isFinal: boolean;
  /** From when on the last refund or cancellation must be in the figure. */
  postedBy: Date | null;
  entries: { orderItemId: string | null; amountMyr: Decimal }[];
}

const ZERO = money('0');
const sum = (amounts: (Decimal | null)[]) =>
  amounts.reduce<Decimal>((total, amount) => (amount ? total.plus(amount) : total), ZERO);

const isOpen = ({ status, boughtLateAt }: FinancePurchase) =>
  status === 'CREATED' || status === 'SUBMITTED' || boughtLateAt !== null;
/** Paid for, or about to be. */
const isCounted = (purchase: FinancePurchase) =>
  isOpen(purchase) || purchase.status === 'SUCCEEDED' || purchase.status === 'SURPLUS';

export function financeInputOf(
  item: FinanceItem,
  settlement: FinanceSettlement | null,
): FinanceItemInput {
  const { units, lines } = item;
  const purchases = units.flatMap((unit) => unit.purchases).filter(isCounted);
  // Staff may still buy for a unit that failed, so that its price alone would look too good.
  const waiting = units.filter(
    (unit) => !item.isCancelled && !isEnded(unit) && !unit.purchases.some(isCounted),
  );
  const own = settlement?.entries.filter((entry) => entry.orderItemId === item.id) ?? [];
  return {
    id: item.id,
    grossMyr: item.unitPriceMyr.times(soldUnits(item)),
    costUsd: sum([
      ...purchases.map(({ costUsd }) => costUsd),
      ...waiting.map(() => item.productCostUsd),
    ]),
    creditUsd: sum(units.flatMap((unit) => creditsOf(unit, lineOf(item, unit)))),
    refundMyr: sum(
      lines
        .filter(({ refundStatus }) => isStanding(refundStatus))
        .map(({ buyerRefundMyr }) => buyerRefundMyr),
    ),
    settledMyr: sum(own.map(({ amountMyr }) => amountMyr)),
  };
}

/** For the reports. A line whose unit isn't known counts as one unit too. */
export function unitCountsOf(item: FinanceItem) {
  const refunded = item.lines.filter(({ refundStatus }) => isStanding(refundStatus)).length;
  return { unitsSold: soldUnits(item), unitsRefunded: Math.min(refunded, item.quantity) };
}

/** What was cancelled was never sold, unless a refund covers it: then the buyer had paid for it. */
function soldUnits(item: FinanceItem): number {
  const { isCancelled, quantity, lines } = item;
  if (isCancelled) return Math.min(lines.length, quantity);
  const own = lines.filter((line) => line.isForCancellation).length;
  return quantity - cancelledAlone(item, { own, others: lines.length - own });
}

const lineOf = ({ lines }: FinanceItem, unit: FinanceUnit) =>
  lines.find(({ unitId }) => unitId === unit.id);

/** The credit for the unit's own eSIM is on its refund line or on the purchase, and counts once. */
const creditsOf = ({ purchases }: FinanceUnit, line?: FinanceLine): (Decimal | null)[] =>
  purchases
    .filter(isCounted)
    .map(({ status, providerCreditUsd }) =>
      status === 'SUCCEEDED' ? (line?.providerCreditUsd ?? providerCreditUsd) : providerCreditUsd,
    );

export const settlementInputOf = ({ settlement }: FinanceOrder) =>
  settlement?.readAt
    ? {
        netMyr: sum(settlement.entries.map(({ amountMyr }) => amountMyr)),
        final: settlement.isFinal,
      }
    : null;

/** Why an order is not FINAL. */
export type OpenReason =
  | 'SETTLEMENT_NOT_FINAL'
  | 'SETTLEMENT_STALE'
  | 'SETTLEMENT_GIVEN_UP'
  | 'SETTLEMENT_NOT_ASKED'
  | 'UNIT_OPEN'
  | 'PURCHASE_OPEN'
  | 'UNKNOWN_ITEM'
  | 'REFUND_OPEN'
  | 'REFUND_NEEDS_UNIT'
  | 'REFUND_CONFLICT'
  | 'CREDIT_PENDING'
  | 'SPARE_ESIM';

/** Empty if the order is FINAL. */
export function openReasonsOf(order: FinanceOrder): OpenReason[] {
  const settlement = settlementReasonOf(order);
  return [...(settlement ? [settlement] : []), ...unresolvedOf(order)];
}

function settlementReasonOf(order: FinanceOrder): OpenReason | null {
  const { channel, settlement } = order;
  if (channel === 'WEBSITE' || isSettled({ channel, settlement: settlementInputOf(order) })) {
    return null;
  }
  if (order.isBeforeGoLive) return 'SETTLEMENT_NOT_ASKED';
  if (settlement && !settlement.nextReadAt) return 'SETTLEMENT_GIVEN_UP';
  if (!settlement?.postedBy) return 'SETTLEMENT_NOT_FINAL';
  const isPosted = settlement.readAt !== null && settlement.readAt >= settlement.postedBy;
  return isPosted ? 'SETTLEMENT_NOT_FINAL' : 'SETTLEMENT_STALE';
}

/** Everything but the settlement. */
export function unresolvedOf(order: FinanceOrder): OpenReason[] {
  const { items, refunds } = order;
  const units = items.flatMap((item) => item.units);
  const purchases = units.flatMap((unit) => unit.purchases);
  const lines = items.flatMap((item) => item.lines);
  const isMissingUnits = items.some(
    (item) =>
      !item.isCancelled &&
      item.productId !== null &&
      item.units.length < item.quantity - item.cancelledQuantity,
  );
  const open: Record<Exclude<OpenReason, `SETTLEMENT_${string}`>, boolean> = {
    UNIT_OPEN: isMissingUnits || units.some((unit) => unit.status !== 'DELIVERED' && !isEnded(unit)),
    PURCHASE_OPEN: purchases.some(isOpen),
    UNKNOWN_ITEM: hasUnknownItem({
      items,
      units: items.flatMap((item) =>
        item.units.map((unit) => ({ ...unit, orderItemId: item.id, deliveryHold: false })),
      ),
      lines: [],
    }),
    REFUND_OPEN: refunds.some(({ status }) => status === 'REQUESTED' || status === 'APPROVED'),
    REFUND_NEEDS_UNIT: lines.some(({ unitId }) => unitId === null),
    REFUND_CONFLICT: order.hasRefundConflict,
    CREDIT_PENDING: lines.some(({ creditStatus }) => creditStatus === 'PENDING'),
    SPARE_ESIM: items.some((item) =>
      item.units.some((unit) => hasOpenSpare(order, unit, lineOf(item, unit))),
    ),
  };
  return (Object.keys(open) as (keyof typeof open)[]).filter((reason) => open[reason]);
}

/** Whether staff still have to claim a credit for a spare eSIM, or to say that there is none. */
function hasOpenSpare({ facts }: FinanceOrder, unit: FinanceUnit, line?: FinanceLine): boolean {
  return unit.purchases
    .filter((each) => each.providerCreditUsd === null)
    .filter((purchase) => refuseSpareCredit({ unit, purchase, line }) === null)
    .some((purchase) => {
      const isSecond = purchase.status === 'SURPLUS';
      const own = endedUnitFact(purchase);
      // One fact is about all second eSIMs of the order together. A new one always raises another.
      const about = facts.filter(
        (fact) =>
          (isSecond && fact.code === 'SURPLUS_ESIM') ||
          (fact.code === own.code && fact.facts === own.facts),
      );
      return about.length === 0 || about.some(({ acknowledgedAt }) => acknowledgedAt === null);
    });
}
