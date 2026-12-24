import type { Tx } from '../db/transaction.js';

// What orders and refunds note about an order's settlement. SettlementService reads it. The caller
// has locked the order.

/** A marketplace order was paid. From now on we ask what the marketplace pays us for it. */
export async function startSettlement(tx: Tx, orderId: string, now: Date): Promise<void> {
  await tx.orderSettlement.createMany({ data: [{ orderId, nextReadAt: now }], skipDuplicates: true });
}

/**
 * What the buyer got back for the order has changed, so the figure that we have may be too high. It
 * is read again at once, also if we had given up on it.
 */
export async function noteRefund(tx: Tx, orderId: string, now: Date): Promise<void> {
  await tx.$executeRaw`
    UPDATE "OrderSettlement" s SET "isStale" = true, "refundedAt" = ${now}::timestamptz,
      "nextReadAt" = ${now}::timestamptz, "updatedAt" = now(),
      "beforeRefundMyr" = CASE WHEN s."readAt" IS NOT NULL THEN (
        SELECT COALESCE(sum(e."amountMyr"), 0) FROM "SettlementEntry" e
        WHERE e."orderId" = s."orderId") END
    WHERE s."orderId" = ${orderId}::uuid`;
}
