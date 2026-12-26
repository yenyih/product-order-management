import type { Tx } from '../db/transaction.js';
import { announceFulfilled } from '../orders/fulfilled.js';
import { type AttentionReason, refreshOrderStatus } from '../orders/order-status.js';
import type { OutboxService } from '../outbox/outbox.service.js';

// What is done to deliveries both by the worker and by staff. The caller has locked the orders.

/** The buyer has the link for these units, which were ready. */
export async function markDelivered(
  tx: Tx,
  outbox: OutboxService,
  { orderId, unitIds, now, settled = [] }: {
    orderId: string;
    unitIds: string[];
    now: Date;
    settled?: AttentionReason[];
  },
): Promise<void> {
  await tx.esimUnit.updateMany({
    where: { id: { in: unitIds } },
    data: { status: 'DELIVERED', deliveredAt: now },
  });
  await refreshOrderStatus(tx, orderId, { remove: settled });
  await announceFulfilled(tx, outbox, orderId);
  if (unitIds.length > 0) await outbox.add(tx, [{ type: 'finance.stale', entityId: orderId }]);
}

/** Starts the error of a failed attempt that no longer counts towards giving up. */
const NO_LONGER_COUNTS = 'RESET: ';
export const NO_LONGER_COUNTS_PATTERN = `${NO_LONGER_COUNTS}%`;

/** The next try of each order's message is the first of a new 24 hours. */
export async function forgetFailedTries(tx: Tx, orderIds: string[]): Promise<void> {
  await tx.$executeRaw`
    UPDATE "DeliveryAttempt" a
    SET error = ${NO_LONGER_COUNTS}::text || COALESCE(a.error, ''), "updatedAt" = now()
    FROM "EsimUnit" u JOIN "OrderItem" i ON i.id = u."orderItemId"
    WHERE a."unitId" = u.id AND i."orderId" = ANY(${orderIds}::uuid[]) AND a.status = 'FAILED'
      AND COALESCE(a.error, '') NOT LIKE ${NO_LONGER_COUNTS_PATTERN}`;
}
