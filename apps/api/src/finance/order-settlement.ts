import type { Tx } from '../db/transaction.js';
import { POSTED_WITHIN_MS } from './settlement-rules.js';

// What orders and refunds note about an order's settlement. SettlementService reads it. The caller
// has locked the order.

/** A marketplace order was paid. From now on we ask what the marketplace pays us for it. */
export async function startSettlement(tx: Tx, orderId: string, now: Date): Promise<void> {
  await tx.orderSettlement.createMany({ data: [{ orderId, nextReadAt: now }], skipDuplicates: true });
}

const postedBy = (now: Date) => new Date(now.getTime() + POSTED_WITHIN_MS);

/**
 * What the buyer got back for the order has changed, so the figure that we have may be too high. It
 * is read again once the marketplace has had the time to post that, also if we had given up on it.
 */
export async function noteRefund(tx: Tx, orderId: string, now: Date): Promise<void> {
  await tx.orderSettlement.updateMany({
    where: { orderId },
    data: { isFinal: false, refundedAt: now, nextReadAt: postedBy(now) },
  });
}

/**
 * The order or some of its items were cancelled, which is saved already. If nothing is left of it,
 * this is as with a refund. Otherwise the reads go on as they were, or start again now.
 */
export async function noteCancellation(tx: Tx, orderId: string, now: Date): Promise<void> {
  await tx.$executeRaw`
    UPDATE "OrderSettlement" s SET "isFinal" = false, "updatedAt" = now(),
      "nextReadAt" = CASE
        WHEN o."cancelledAt" IS NULL AND EXISTS (
          SELECT 1 FROM "OrderItem" i WHERE i."orderId" = o.id AND i."cancelledAt" IS NULL)
        THEN COALESCE(s."nextReadAt", ${now}::timestamptz)
        ELSE ${postedBy(now)}::timestamptz END
    FROM "Order" o WHERE o.id = s."orderId" AND s."orderId" = ${orderId}::uuid`;
}
