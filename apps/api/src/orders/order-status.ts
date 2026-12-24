import type { Tx } from '../db/transaction.js';
import type { OrderStatus, UnitStatus } from '../generated/prisma/client.js';

export type PaymentState = 'UNPAID' | 'PAID' | 'CANCELLED';

/** Why staff have to look at an order. */
export type AttentionReason =
  /** An item's SKU isn't sold on the order's channel, so nothing was bought for it. */
  | 'UNKNOWN_SKU'
  /** The marketplace reports other items, quantities, prices or buyer details than we stored. */
  | 'ORDER_CHANGED'
  /** The order or an item was cancelled after its purchase was sent to the provider. */
  | 'CANCELLED_AFTER_PURCHASE'
  /** Reported as paid after it was cancelled. Nothing was bought. */
  | 'PAID_AFTER_CANCEL'
  /** The provider sold us no eSIM for a unit. Staff can start another attempt. */
  | 'PURCHASE_FAILED'
  /** The provider sold us an eSIM after all for a failed purchase, and a newer one was sent. */
  | 'LATE_PURCHASE'
  /** The provider sold us two eSIMs for one unit. Staff claim a credit for the spare one. */
  | 'SURPLUS_ESIM'
  /** The provider reports an eSIM that is another purchase's, or not the one it issued before. */
  | 'ESIM_CONFLICT'
  /** A paid unit has waited 30 minutes for the outcome of its purchase. */
  | 'PURCHASE_DELAYED'
  /**
   * eSIMs are ready, and we can't reach the buyer: there is no address to email the order page link
   * to, and no chat, or the marketplace refused the message. Staff send the link.
   */
  | 'NO_BUYER_EMAIL'
  /** Already shipped, finished or being returned when we first saw it paid. Nothing was bought. */
  | 'FIRST_SEEN_LATE'
  /** The marketplace couldn't be told for 24 hours that the buyer has everything. */
  | 'CONFIRM_FAILED'
  /**
   * The email or chat message with the order page link can't be sent. Nothing is tried until the
   * address changes.
   */
  | 'DELIVERY_FAILED';

/** `Order.attentionReason` with `reason` in it, after any earlier ones. */
export function addReason(reasons: string | null, reason: AttentionReason): string {
  if (reasons === null) return reason;
  return reasons.split(',').includes(reason) ? reasons : `${reasons},${reason}`;
}

/** `Order.attentionReason` without `reason`. */
export function removeReason(reasons: string | null, reason: AttentionReason): string | null {
  const left = reasons?.split(',').filter((code) => code !== reason);
  return left?.join(',') || null;
}

/** The first rule that fits decides. Cancelled and refunded units don't hold up the others. */
export function deriveOrderStatus(
  units: UnitStatus[],
  paymentState: PaymentState,
  attentionReason: string | null,
): OrderStatus {
  if (attentionReason !== null || units.includes('FAILED')) return 'NEEDS_ATTENTION';
  if (paymentState === 'UNPAID') return 'PENDING_PAYMENT';
  if (paymentState === 'CANCELLED') return 'CANCELLED';
  // Paid, but there is nothing to deliver.
  if (units.length === 0) return 'NEEDS_ATTENTION';
  if (units.every((unit) => unit === 'CANCELLED')) return 'CANCELLED';
  const open = units.filter((unit) => unit !== 'CANCELLED' && unit !== 'REFUNDED');
  if (open.length === 0) return 'REFUNDED';
  if (open.every((unit) => unit === 'DELIVERED')) return 'DELIVERED';
  return open.includes('DELIVERED') ? 'PARTIALLY_DELIVERED' : 'PROCESSING';
}

/**
 * Saves the status that follows from the order's units and payment. Call it after every change to
 * either, in the same transaction, which must have locked the order before the change: otherwise
 * two changes at once could each miss the other. Reasons in `remove` go first, then those in `add`
 * join the ones left.
 */
export async function refreshOrderStatus(
  tx: Tx,
  orderId: string,
  { add = [], remove = [] }: { add?: AttentionReason[]; remove?: AttentionReason[] } = {},
): Promise<void> {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { status: true, paidAt: true, cancelledAt: true, attentionReason: true },
  });
  const units = await tx.esimUnit.findMany({
    where: { orderItem: { orderId } },
    select: { status: true },
  });
  const paymentState = order.cancelledAt ? 'CANCELLED' : order.paidAt ? 'PAID' : 'UNPAID';
  const kept = remove.reduce(removeReason, order.attentionReason);
  const attentionReason = add.reduce<string | null>(addReason, kept);
  const status = deriveOrderStatus(
    units.map((unit) => unit.status),
    paymentState,
    attentionReason,
  );
  if (status === order.status && attentionReason === order.attentionReason) return;
  await tx.order.update({ where: { id: orderId }, data: { status, attentionReason } });
}

/**
 * Adds `reason` to many orders in one statement. The caller has locked them, and knows that they
 * don't have it yet.
 */
export async function flagOrders(tx: Tx, orderIds: string[], reason: AttentionReason): Promise<void> {
  // An order with any reason needs attention, whatever its units say.
  await tx.$executeRaw`
    UPDATE "Order" SET "attentionReason" = concat_ws(',', "attentionReason", ${reason}::text),
      status = 'NEEDS_ATTENTION', "updatedAt" = now()
    WHERE id = ANY(${orderIds}::uuid[])`;
}
