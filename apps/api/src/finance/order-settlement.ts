import type { Tx } from '../db/transaction.js';
import { POSTED_WITHIN_MS } from './settlement-rules.js';

// What orders and refunds note about an order's settlement. SettlementService reads it. The caller
// has locked the order.

/** A marketplace order was paid. From now on we ask what the marketplace pays us for it. */
export async function startSettlement(tx: Tx, orderId: string, now: Date): Promise<void> {
  await tx.orderSettlement.createMany({ data: [{ orderId, nextReadAt: now }], skipDuplicates: true });
}

/** Not final any more, and read again once the marketplace has had the time to post what happened. */
const putOff = (now: Date) => ({
  isFinal: false,
  isExtraRead: false,
  nextReadAt: new Date(now.getTime() + POSTED_WITHIN_MS),
});

/**
 * What the buyer got back for the order has changed, or may have, so the figure that we have may be
 * too high. Starts the reads again if we had given up.
 */
export async function noteRefund(tx: Tx, orderId: string, now: Date): Promise<void> {
  await tx.orderSettlement.updateMany({
    where: { orderId },
    data: { ...putOff(now), refundedAt: now },
  });
}

/** As `noteRefund`, for an order of which all or some items were cancelled at `now`. */
export async function noteCancellation(tx: Tx, orderId: string, now: Date): Promise<void> {
  await tx.orderSettlement.updateMany({ where: { orderId }, data: putOff(now) });
}
