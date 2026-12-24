import { money, suggestUnits } from '@esim/domain';
import type { Permission } from '../auth/permissions.js';
import type { CreditStatus, PurchaseStatus, UnitStatus } from '../generated/prisma/client.js';
import type { Refusal } from '../http/refusal.js';
import {
  isEnded,
  isSent,
  issuedPurchase,
  type ItemState,
  type LineState,
  type RefundOrder,
  type RefundState,
  type UnitState,
} from './refund-order.js';

// What staff may do with a refund now. The actions and the refund's page both ask these rules, so
// they can't disagree.

/** A check of the eSIM's use is good for this long. */
export const CHECK_VALID_MS = 15 * 60_000;

export const linesOf = ({ lines }: RefundOrder, refund: RefundState): LineState[] =>
  lines.filter((line) => line.active && line.refundId === refund.id);

export const unitOf = ({ units }: RefundOrder, line: LineState): UnitState | undefined =>
  units.find(({ id }) => id === line.unitId);

export const itemOf = ({ items }: RefundOrder, line: LineState): ItemState =>
  items.find(({ id }) => id === line.orderItemId)!;

/**
 * Whether staff decide about it: a request from our website, or an order that was cancelled after we
 * had bought. Once the marketplace has a refund of its own, it decides.
 */
export const isOurs = ({ channel }: RefundOrder, { externalRefundId }: RefundState): boolean =>
  channel === 'WEBSITE' || externalRefundId === null;

const NOT_REQUESTED = {
  code: 'REFUND_NOT_REQUESTED',
  message: 'This refund is decided already',
};
const PLATFORM_DECIDES = {
  code: 'PLATFORM_DECIDES',
  message: 'The marketplace decides about this refund. We follow what it says',
};

/** The buyer gets, or has got, the money. */
export const isStanding = (status: RefundState['status']): boolean =>
  status === 'APPROVED' || isPaid(status);

export const isPaid = (status: RefundState['status']): boolean =>
  status === 'BUYER_REFUNDED' || status === 'CLOSED';

/** What is known about the use of a line's eSIM. Null if that is enough to decide. */
function missingCheck(order: RefundOrder, line: LineState, now: Date): 'OLD' | 'UNKNOWN' | null {
  const unit = unitOf(order, line);
  const purchase = unit && issuedPurchase(unit);
  if (!purchase) return null;
  const { usageCheckedAt: checkedAt, usageAtRequest: usage } = line;
  if (!checkedAt || now.getTime() - checkedAt.getTime() > CHECK_VALID_MS) return 'OLD';
  // The provider has told us since that its days have begun.
  if (usage === 'NOT_ACTIVATED' && purchase.activatedAt) return 'OLD';
  return usage === 'UNKNOWN' ? 'UNKNOWN' : null;
}

export function refuseApproving(
  order: RefundOrder,
  refund: RefundState,
  { now, usageUnknown }: { now: Date; usageUnknown: boolean },
): Refusal | null {
  if (refund.status !== 'REQUESTED') return NOT_REQUESTED;
  if (!isOurs(order, refund)) return PLATFORM_DECIDES;
  const missing = linesOf(order, refund).map((line) => missingCheck(order, line, now));
  if (missing.includes('OLD')) {
    return {
      code: 'USAGE_CHECK_NEEDED',
      message: 'Check first whether the eSIM was used. A check is good for 15 minutes',
    };
  }
  if (missing.includes('UNKNOWN') && !usageUnknown) {
    return {
      code: 'USAGE_UNKNOWN',
      message:
        'The provider could not say whether the eSIM was used. Check again, or confirm that you ' +
        'decide without knowing',
    };
  }
  return null;
}

export function refuseRejecting(order: RefundOrder, refund: RefundState): Refusal | null {
  if (refund.status !== 'REQUESTED') return NOT_REQUESTED;
  if (!isOurs(order, refund)) return PLATFORM_DECIDES;
  if (linesOf(order, refund).some((line) => itemOf(order, line).isCancelled)) {
    return {
      code: 'ORDER_CANCELLED',
      message: 'The order is cancelled. Approve the refund, with 0.00 if the buyer gets nothing',
    };
  }
  return null;
}

export function refuseChecking(order: RefundOrder, refund: RefundState): Refusal | null {
  if (refund.status !== 'REQUESTED') return NOT_REQUESTED;
  const hasEsim = linesOf(order, refund).some((line) => {
    const unit = unitOf(order, line);
    return unit && issuedPurchase(unit);
  });
  if (hasEsim) return null;
  return { code: 'NOTHING_TO_CHECK', message: 'No eSIM has been issued for this refund yet' };
}

export const refusePaying = ({ status }: RefundState): Refusal | null =>
  status === 'APPROVED'
    ? null
    : {
        code: 'REFUND_NOT_APPROVED',
        message: 'This refund is not approved, or the buyer has been refunded already',
      };

export const refuseConfirming = (order: RefundOrder, refund: RefundState): Refusal | null =>
  linesOf(order, refund).some(({ unitId }) => unitId === null)
    ? null
    : { code: 'NO_UNIT_TO_CONFIRM', message: 'The units of this refund are known' };

const NO_ESIM_YET = {
  code: 'PURCHASE_NOT_SETTLED',
  message: 'We do not know yet whether the provider sold us this eSIM. Wait for its answer',
};

export function refuseLineCredit(order: RefundOrder, line: LineState): Refusal | null {
  const unit = unitOf(order, line);
  if (!line.active || !line.appliedAt || !unit) {
    return { code: 'NOT_REFUNDED_YET', message: 'The unit of this line is not refunded yet' };
  }
  if (line.creditStatus === 'NOT_NEEDED') {
    return { code: 'CREDIT_NOT_NEEDED', message: 'We paid the provider nothing for this unit' };
  }
  return issuedPurchase(unit) ? null : NO_ESIM_YET;
}

/** Sold to us, and no one gets it. */
interface Spare {
  unit: { status: UnitStatus };
  purchase: { status: PurchaseStatus; boughtLateAt: Date | null };
  /** The unit's line that still counts. */
  line?: { appliedAt: Date | null; creditStatus: CreditStatus };
}

/** Whether the credit for an eSIM belongs on its own purchase, as no refund line takes care of it. */
export function refuseSpareCredit({ unit, purchase, line }: Spare): Refusal | null {
  const isSecond = purchase.status === 'SURPLUS';
  const isOnLine = line?.appliedAt && line.creditStatus !== 'NOT_NEEDED';
  if (isSecond && purchase.boughtLateAt) return NO_ESIM_YET;
  if (isSecond || (purchase.status === 'SUCCEEDED' && isEnded(unit) && !isOnLine)) return null;
  return {
    code: 'NOT_A_SPARE_ESIM',
    message: 'This eSIM is not a spare one. The credit for a refunded unit goes on its refund',
  };
}

const INSTALLED = ['Installed', 'Enabled', 'Disabled'];

/** Which units of an item its open lines are most likely about, the likeliest first. */
export function suggestFor(units: UnitState[], quantity: number): string[] {
  return suggestUnits(
    units.map((unit) => {
      const issued = issuedPurchase(unit);
      return {
        id: unit.id,
        isBought: isSent(unit),
        isDelivered: unit.status === 'DELIVERED',
        isInstalled: INSTALLED.includes(issued?.profileState ?? ''),
        isActivated: Boolean(issued?.activatedAt),
      };
    }),
    quantity,
  );
}

/** Units of the item that no refund names yet. */
export const freeUnits = ({ units, lines }: RefundOrder, itemId: string): UnitState[] => {
  const taken = new Set(lines.filter(({ active }) => active).map(({ unitId }) => unitId));
  return units.filter((unit) => unit.orderItemId === itemId && !taken.has(unit.id));
};

export const isMoreThan = (amount: string, limit: string) => money(amount).greaterThan(money(limit));

/** How ending the line's eSIM at the provider went. */
export const terminationOf = (
  line: Pick<LineState, 'terminationResult' | 'terminationError' | 'terminationDueAt'>,
) => ({
  result: line.terminationResult,
  error: line.terminationError,
  isOpen: line.terminationDueAt !== null,
});

/** Named as in their addresses. */
export type RefundAction = 'approve' | 'reject' | 'check-usage' | 'buyer-refunded' | 'confirm-units';

export const REFUND_PERMISSIONS: Record<RefundAction, Permission> = {
  approve: 'refunds.approve',
  reject: 'refunds.approve',
  'check-usage': 'refunds.confirm_unit',
  // Whoever settles the money with the provider also does so with the buyer.
  'buyer-refunded': 'refunds.record_credit',
  'confirm-units': 'refunds.confirm_unit',
};

export const refundRefusals = (
  order: RefundOrder,
  refund: RefundState,
  now: Date,
): Record<RefundAction, Refusal | null> => ({
  approve: refuseApproving(order, refund, { now, usageUnknown: false }),
  reject: refuseRejecting(order, refund),
  'check-usage': refuseChecking(order, refund),
  'buyer-refunded': refusePaying(refund),
  'confirm-units': refuseConfirming(order, refund),
});
