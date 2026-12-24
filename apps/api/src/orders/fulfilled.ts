import type { Tx } from '../db/transaction.js';
import { Prisma } from '../generated/prisma/client.js';
import type { OutboxService } from '../outbox/outbox.service.js';

/**
 * A condition on the "Order" row `o`: the buyer has every eSIM that is still wanted, and at least
 * one. Cancelled items don't count, whatever became of their units, and a cancelled order never
 * fits. An item with an unknown SKU has no units until staff add them, and keeps the order open.
 */
export const isFulfilled = Prisma.sql`(
  o."cancelledAt" IS NULL
  AND EXISTS (
    SELECT 1 FROM "OrderItem" i JOIN "EsimUnit" u ON u."orderItemId" = i.id
    WHERE i."orderId" = o.id AND i."cancelledAt" IS NULL AND u.status = 'DELIVERED')
  AND NOT EXISTS (
    SELECT 1 FROM "OrderItem" i
    WHERE i."orderId" = o.id AND i."cancelledAt" IS NULL AND i.quantity > (
      SELECT count(*) FROM "EsimUnit" u WHERE u."orderItemId" = i.id))
  AND NOT EXISTS (
    SELECT 1 FROM "OrderItem" i JOIN "EsimUnit" u ON u."orderItemId" = i.id
    WHERE i."orderId" = o.id AND i."cancelledAt" IS NULL
      AND u.status NOT IN ('DELIVERED', 'CANCELLED', 'REFUNDED')))`;

/**
 * Adds `order.fulfilled` if the order has become fulfilled, at most once per order. Call it after
 * every change that can complete one, in the same transaction, which has locked the order.
 */
export async function announceFulfilled(
  tx: Tx,
  outbox: OutboxService,
  orderId: string,
): Promise<void> {
  const [order] = await tx.$queryRaw<{ id: string }[]>`
    SELECT o.id FROM "Order" o
    WHERE o.id = ${orderId}::uuid AND o."channelConfirmedAt" IS NULL AND ${isFulfilled}
      AND NOT EXISTS (
        SELECT 1 FROM "OutboxEvent" e
        WHERE e."entityId" = o.id::text AND e.type = 'order.fulfilled')`;
  if (order) await outbox.add(tx, [{ type: 'order.fulfilled', entityId: order.id }]);
}
