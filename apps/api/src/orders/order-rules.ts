import type { Permission } from '../auth/permissions.js';
import { planRetry } from '../fulfilment/retry-rules.js';
import type { Prisma } from '../generated/prisma/client.js';
import { type AttentionReason, reasonsOf } from './order-status.js';

// What staff may do with an order now. The actions and the order's page both ask these rules, so
// they can't disagree.

/** Why an action isn't possible, in words for staff. */
export interface Refusal {
  code: string;
  message: string;
}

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
  refunds: { select: { id: true } },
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
            select: { status: true, attemptNo: true, channelOrderNo: true, boughtLateAt: true },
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

/** Units that were held when the order was paid, so that nothing was ever bought for them. */
export const neverBought = ({ items }: OrderState): string[] =>
  idsOf(
    items
      .filter((item) => !item.cancelledAt)
      .flatMap(({ units }) => units)
      .filter((u) => u.status === 'PENDING' && u.deliveryHold && u.purchases.length === 0),
  );

/** Units whose eSIM may go to the buyer now. */
export const readyUnits = (order: OrderState): string[] =>
  idsOf(unitsOf(order).filter((unit) => unit.status === 'ISSUED' && !unit.deliveryHold));

/** Units that failed, but that no one wants any more. */
export const failedAndUnwanted = ({ cancelledAt, items }: OrderState): string[] =>
  idsOf(
    items
      .filter((item) => cancelledAt ?? item.cancelledAt)
      .flatMap(({ units }) => units)
      .filter(({ status }) => status === 'FAILED'),
  );

export const hasUnknownItem = ({ items }: OrderState): boolean =>
  items.some((item) => !item.cancelledAt && item.productId === null);

const CANCELLED = { code: 'ORDER_CANCELLED', message: 'This order is cancelled' };
const NOT_PAID = { code: 'ORDER_NOT_PAID', message: 'This order is not paid yet' };
const HAS_REFUND = {
  code: 'ORDER_HAS_REFUND',
  message: 'This order has a refund, so nothing more is bought for it',
};

/** Null if the action is possible. */
type Rule = (order: OrderState) => Refusal | null;

export const refuseBuying: Rule = (order) => {
  if (order.cancelledAt) return CANCELLED;
  if (!order.paidAt) return NOT_PAID;
  if (order.refunds.length > 0) return HAS_REFUND;
  if (neverBought(order).length > 0) return null;
  return {
    code: 'NOTHING_TO_BUY',
    message: 'No unit is on hold without a purchase. Someone may have bought them already',
  };
};

export const refuseClosing: Rule = (order) => {
  if (order.cancelledAt) return CANCELLED;
  if (!order.paidAt) return NOT_PAID;
  if (neverBought(order).length > 0) return null;
  return {
    code: 'NOTHING_TO_CLOSE',
    message: 'No unit is on hold without a purchase. Someone may have bought or closed them already',
  };
};

export const refuseIdentifying = (order: OrderState, item: Item): Refusal | null => {
  if (order.cancelledAt) return CANCELLED;
  if (item.cancelledAt) return { code: 'ITEM_CANCELLED', message: 'This item is cancelled' };
  if (item.productId !== null) {
    return { code: 'ITEM_ALREADY_IDENTIFIED', message: 'This item already has another product' };
  }
  return order.refunds.length > 0 ? HAS_REFUND : null;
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
    case 'ORDER_CHANGED':
      // Units held because of the difference would wait for ever, and nothing would show it.
      return order.cancelledAt !== null || neverBought(order).length === 0;
    case 'PURCHASE_FAILED': {
      const failed = unitsOf(order).filter(({ status }) => status === 'FAILED');
      return failed.length === failedAndUnwanted(order).length;
    }
    // Nothing is bought for a cancelled order, so there is nothing to decide any more.
    case 'UNKNOWN_SKU':
      return order.cancelledAt !== null;
    case 'FIRST_SEEN_LATE':
      return (
        order.cancelledAt !== null || (neverBought(order).length === 0 && !hasUnknownItem(order))
      );
    case 'CANCELLED_AFTER_PURCHASE':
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
  | 'mark-sent'
  | 'retry-confirmation'
  | 'acknowledge';

export const permissionOf = (action: OrderAction): Permission =>
  action === 'retry-purchase' ? 'purchases.retry' : 'orders.manage';

export const unitActions = (unit: Unit): OrderAction[] =>
  typeof planRetry(unit) === 'string' ? [] : ['retry-purchase'];

export const itemActions = (order: OrderState, item: Item): OrderAction[] =>
  refuseIdentifying(order, item) ? [] : ['identify'];

/** Everything that is possible now, with the order or any part of it. */
export function orderActions(order: OrderState): OrderAction[] {
  const possible: Record<OrderAction, boolean> = {
    'retry-purchase': unitsOf(order).some((unit) => unitActions(unit).length > 0),
    'buy-held-units': !refuseBuying(order),
    'close-held-units': !refuseClosing(order),
    identify: order.items.some((item) => itemActions(order, item).length > 0),
    'resend-delivery': !refuseResending(order),
    'buyer-email': !refuseChangingEmail(order),
    'page-link': true,
    'mark-sent': !refuseMarkingSent(order),
    'retry-confirmation': !refuseConfirming(order),
    acknowledge: reasonsOf(order.attentionReason).some((code) => canAcknowledge(order, code)),
  };
  return (Object.keys(possible) as OrderAction[]).filter((action) => possible[action]);
}
