import type { Permission } from '../auth/permissions.js';
import { planRetry } from '../fulfilment/retry-rules.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { Refusal } from '../http/refusal.js';
import { isForCancellation, refuseSpareCredit } from '../refunds/refund-rules.js';
import {
  hasUnknownItem,
  hasUnnamedRefund,
  type HeldState,
  neverBought,
  undecided,
} from './held-units.js';
import { type AttentionReason, reasonsOf } from './order-status.js';

// What staff may do with an order now. The actions and the order's page both ask these rules, so
// they can't disagree.

/** What the rules look at. */
export const ORDER_STATE = {
  id: true,
  channel: true,
  externalOrderId: true,
  buyerEmail: true,
  correctedEmail: true,
  paidAt: true,
  cancelledAt: true,
  attentionReason: true,
  refunds: {
    orderBy: { id: 'asc' },
    select: {
      id: true,
      status: true,
      externalRefundId: true,
      requestKey: true,
      lines: {
        where: { active: true },
        select: {
          refundId: true,
          orderItemId: true,
          unitId: true,
          active: true,
          heldUnitIds: true,
          appliedAt: true,
          creditStatus: true,
          terminationResult: true,
          terminationError: true,
          terminationDueAt: true,
        },
      },
    },
  },
  items: {
    orderBy: { externalLineId: 'asc' },
    select: {
      id: true,
      sku: true,
      productId: true,
      cancelledAt: true,
      units: {
        orderBy: { unitIndex: 'asc' },
        select: {
          id: true,
          status: true,
          deliveryHold: true,
          purchases: {
            orderBy: { attemptNo: 'desc' },
            select: {
              id: true,
              status: true,
              attemptNo: true,
              channelOrderNo: true,
              boughtLateAt: true,
              providerCreditUsd: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.OrderSelect;

export type OrderState = Prisma.OrderGetPayload<{ select: typeof ORDER_STATE }>;
type Item = OrderState['items'][number];
type Unit = Item['units'][number];

const idsOf = (units: Unit[]) => units.map(({ id }) => id);
const unitsOf = (order: OrderState) => order.items.flatMap(({ units }) => units);
const has = (order: OrderState, code: AttentionReason) =>
  reasonsOf(order.attentionReason).includes(code);

/** The order as the rules about held units see it. */
export const heldStateOf = ({ cancelledAt, items, refunds }: OrderState): HeldState => ({
  items: items.map((item) => ({
    id: item.id,
    productId: item.productId,
    isCancelled: (cancelledAt ?? item.cancelledAt) !== null,
  })),
  units: items.flatMap(({ id, units }) => units.map((unit) => ({ ...unit, orderItemId: id }))),
  lines: refunds.flatMap(({ lines }) => lines),
});

/** Units whose eSIM may go to the buyer now. */
export const readyUnits = (order: OrderState): string[] =>
  idsOf(unitsOf(order).filter((unit) => unit.status === 'ISSUED' && !unit.deliveryHold));

/** Units that failed, but that no one wants any more. */
export function failedAndUnwanted({ cancelledAt, items, refunds }: OrderState): string[] {
  // Of an item that goes on, those that a refund for its cancelled part names.
  const cancelled = new Set(
    refunds.filter(isForCancellation).flatMap(({ lines }) => lines.map(({ unitId }) => unitId)),
  );
  return idsOf(
    items.flatMap((item) =>
      item.units.filter(
        ({ id, status }) =>
          status === 'FAILED' && ((cancelledAt ?? item.cancelledAt) !== null || cancelled.has(id)),
      ),
    ),
  );
}

const CANCELLED = { code: 'ORDER_CANCELLED', message: 'This order is cancelled' };
/** One that was rejected or withdrawn doesn't count. */
export const hasRefund = ({ refunds }: OrderState): boolean =>
  refunds.some(({ status }) => status !== 'REJECTED' && status !== 'WITHDRAWN');

const NOT_PAID = { code: 'ORDER_NOT_PAID', message: 'This order is not paid yet' };

/** Null if the action is possible. */
type Rule = (order: OrderState) => Refusal | null;

/** Null if staff can decide about a held unit. `none` is for when no such unit is left at all. */
function refuseDeciding(order: OrderState, none: Refusal): Refusal | null {
  const state = heldStateOf(order);
  if (undecided(state).length > 0) return null;
  if (neverBought(state).length === 0) return none;
  return {
    code: 'ORDER_HAS_REFUND',
    message:
      'A refund covers every unit that is on hold without a purchase. If it does not say which ' +
      'units it is about, confirm those first',
  };
}

export const refuseBuying: Rule = (order) => {
  if (order.cancelledAt) return CANCELLED;
  if (!order.paidAt) return NOT_PAID;
  return refuseDeciding(order, {
    code: 'NOTHING_TO_BUY',
    message: 'No unit is on hold without a purchase. Someone may have bought them already',
  });
};

export const refuseClosing: Rule = (order) => {
  if (order.cancelledAt) return CANCELLED;
  if (!order.paidAt) return NOT_PAID;
  return refuseDeciding(order, {
    code: 'NOTHING_TO_CLOSE',
    message: 'No unit is on hold without a purchase. Someone may have bought or closed them already',
  });
};

export const refuseIdentifying = (order: OrderState, item: Item): Refusal | null => {
  if (order.cancelledAt) return CANCELLED;
  if (item.cancelledAt) return { code: 'ITEM_CANCELLED', message: 'This item is cancelled' };
  if (item.productId !== null) {
    return { code: 'ITEM_ALREADY_IDENTIFIED', message: 'This item already has another product' };
  }
  if (!hasUnnamedRefund(heldStateOf(order), item.id)) return null;
  return {
    code: 'ORDER_HAS_REFUND',
    message: 'A refund of this item does not say which units it is about. Confirm those first',
  };
};

export const refuseResending: Rule = (order) => {
  if (order.cancelledAt) return CANCELLED;
  if (!has(order, 'DELIVERY_FAILED')) {
    return {
      code: 'DELIVERY_NOT_FAILED',
      message: 'Sending has not failed, or someone has started it again already',
    };
  }
  if (readyUnits(order).length > 0) return null;
  return { code: 'NOTHING_TO_DELIVER', message: 'No eSIM of this order may be delivered now' };
};

export const refuseMarkingSent: Rule = (order) => {
  if (order.cancelledAt) return CANCELLED;
  const waits = has(order, 'NO_BUYER_EMAIL') || has(order, 'DELIVERY_FAILED');
  if (waits && readyUnits(order).length > 0) return null;
  return {
    code: 'NOTHING_TO_MARK',
    message: 'No eSIM of this order waits for staff to send the link',
  };
};

export const refuseChangingEmail: Rule = (order) => (order.cancelledAt ? CANCELLED : null);

export const refuseConfirming: Rule = (order) => {
  if (order.cancelledAt) return CANCELLED;
  if (has(order, 'CONFIRM_FAILED')) return null;
  return {
    code: 'CONFIRMATION_NOT_FAILED',
    message: 'Telling the marketplace has not failed, or someone has started it again already',
  };
};

/** Whether nothing is left to do about the code but to note that someone has seen it. */
export function canAcknowledge(order: OrderState, code: AttentionReason): boolean {
  switch (code) {
    case 'SURPLUS_ESIM':
    case 'LATE_PURCHASE':
    case 'BOUGHT_FOR_ENDED_UNIT':
    case 'ESIM_CONFLICT':
    case 'PAID_AFTER_CANCEL':
    case 'CONFIRM_FAILED':
      return true;
    case 'PURCHASE_FAILED': {
      const failed = unitsOf(order).filter(({ status }) => status === 'FAILED');
      return failed.length === failedAndUnwanted(order).length;
    }
    // Nothing is bought for a cancelled order, so there is nothing to decide any more.
    case 'UNKNOWN_SKU':
      return order.cancelledAt !== null;
    // Held units would wait for ever, and nothing would show it. An unknown item would be bought as
    // soon as it is identified.
    case 'ORDER_CHANGED':
    case 'FIRST_SEEN_LATE': {
      const state = heldStateOf(order);
      // Those that a refund covers count too, as it may still be withdrawn.
      const isSettled = neverBought(state).length === 0 && !hasUnknownItem(state);
      return order.cancelledAt !== null || isSettled;
    }
    case 'REFUND_CONFLICT':
    case 'ACTIVATED_AFTER_REFUND':
      return true;
    case 'CANCELLED_AFTER_PURCHASE':
    case 'REFUND_NEEDS_UNIT':
    case 'PURCHASE_DELAYED':
    case 'NO_BUYER_EMAIL':
    case 'DELIVERY_FAILED':
      return false;
  }
}

/** Named as in their addresses. */
export type OrderAction =
  | 'retry-purchase'
  | 'buy-held-units'
  | 'close-held-units'
  | 'identify'
  | 'resend-delivery'
  | 'buyer-email'
  | 'page-link'
  | 'new-page-link'
  | 'mark-sent'
  | 'retry-confirmation'
  | 'record-credit'
  | 'acknowledge';

export function permissionOf(action: OrderAction): Permission {
  if (action === 'retry-purchase') return 'purchases.retry';
  return action === 'record-credit' ? 'refunds.record_credit' : 'orders.manage';
}

/** The unit's line in the refund that counts, if it has one. */
export const refundLineOf = ({ refunds }: OrderState, unit: Unit) =>
  refunds.flatMap(({ lines }) => lines).find(({ unitId }) => unitId === unit.id);

export function unitActions(order: OrderState, unit: Unit): OrderAction[] {
  const plan = planRetry({ ...unit, hasRefund: refundLineOf(order, unit) !== undefined });
  return typeof plan === 'string' ? [] : ['retry-purchase'];
}

/** Whether the credit for this eSIM is recorded on its purchase, and not on a refund. */
export const isSpareEsim = (
  order: OrderState,
  unit: Unit,
  purchase: Pick<Unit['purchases'][number], 'status' | 'boughtLateAt'>,
): boolean => refuseSpareCredit({ unit, purchase, line: refundLineOf(order, unit) }) === null;

export const itemActions = (order: OrderState, item: Item): OrderAction[] =>
  refuseIdentifying(order, item) ? [] : ['identify'];

/** Everything that is possible now, with the order or any part of it. */
export function orderActions(order: OrderState): OrderAction[] {
  const possible: Record<OrderAction, boolean> = {
    'retry-purchase': unitsOf(order).some((unit) => unitActions(order, unit).length > 0),
    'buy-held-units': !refuseBuying(order),
    'close-held-units': !refuseClosing(order),
    identify: order.items.some((item) => itemActions(order, item).length > 0),
    'resend-delivery': !refuseResending(order),
    'buyer-email': !refuseChangingEmail(order),
    'page-link': true,
    'new-page-link': true,
    'mark-sent': !refuseMarkingSent(order),
    'retry-confirmation': !refuseConfirming(order),
    'record-credit': unitsOf(order).some((unit) =>
      unit.purchases.some((each) => each.providerCreditUsd === null && isSpareEsim(order, unit, each)),
    ),
    acknowledge: reasonsOf(order.attentionReason).some((code) => canAcknowledge(order, code)),
  };
  return (Object.keys(possible) as OrderAction[]).filter((action) => possible[action]);
}
