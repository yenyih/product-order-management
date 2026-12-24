import type { Tx } from '../db/transaction.js';
import { Prisma } from '../generated/prisma/client.js';
import { type AttentionReason, refreshOrderStatus } from '../orders/order-status.js';

/** A paid unit without an outcome for this long is shown to staff. */
const DELAYED_AFTER_MS = 30 * 60_000;

/**
 * The orders with a purchase that has waited too long for its outcome, sent or not. A unit on hold
 * that was never sent waits for staff, who know.
 */
const delayedOrders = (now: Date) => {
  const before = new Date(now.getTime() - DELAYED_AFTER_MS);
  return Prisma.sql`
    SELECT i."orderId" FROM "EsimPurchase" p
    JOIN "EsimUnit" u ON u.id = p."unitId" JOIN "OrderItem" i ON i.id = u."orderItemId"
    WHERE (p.status = 'SUBMITTED' AND p."submittedAt" <= ${before}::timestamptz)
       OR (p.status = 'CREATED' AND p."createdAt" <= ${before}::timestamptz
           AND u.status = 'PENDING' AND NOT u."deliveryHold")`;
};

/** Whether a purchase of this order waits too long. */
export async function hasDelay(tx: Tx, orderId: string, now: Date): Promise<boolean> {
  const [row] = await tx.$queryRaw<[{ delayed: boolean }]>`
    SELECT ${orderId}::uuid IN (${delayedOrders(now)}) AS delayed`;
  return row.delayed;
}

/** Up to `limit` orders that wait too long and aren't flagged, out of `among` if given. */
export async function findUnflaggedDelays(
  tx: Tx,
  now: Date,
  { limit, among }: { limit: number; among?: string[] },
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT o.id FROM "Order" o
    WHERE o.id IN (${delayedOrders(now)})
      AND 'PURCHASE_DELAYED' <> ALL(string_to_array(COALESCE(o."attentionReason", ''), ','))
      ${among ? Prisma.sql`AND o.id = ANY(${among}::uuid[])` : Prisma.empty}
    ORDER BY o.id LIMIT ${limit}`;
  return rows.map(({ id }) => id);
}

/**
 * Saves the order's status after a change to its purchases, with `add` and without the reasons
 * that no longer hold.
 */
export async function refreshOrder(
  tx: Tx,
  orderId: string,
  now: Date,
  add: AttentionReason[] = [],
): Promise<void> {
  const [holds] = await tx.$queryRaw<[{ failed: boolean; late: boolean; surplus: boolean }]>`
    WITH unit AS (
      SELECT u.id, u.status FROM "EsimUnit" u JOIN "OrderItem" i ON i.id = u."orderItemId"
      WHERE i."orderId" = ${orderId}::uuid
    ), purchase AS (
      SELECT p.status, p."boughtLateAt" FROM "EsimPurchase" p JOIN unit ON unit.id = p."unitId"
    )
    SELECT EXISTS (SELECT 1 FROM unit WHERE status = 'FAILED') AS failed,
      EXISTS (SELECT 1 FROM purchase WHERE "boughtLateAt" IS NOT NULL) AS late,
      EXISTS (SELECT 1 FROM purchase WHERE status = 'SURPLUS' AND "boughtLateAt" IS NULL) AS surplus`;
  const remove: AttentionReason[] = [];
  if (!holds.failed) remove.push('PURCHASE_FAILED');
  if (!holds.late) remove.push('LATE_PURCHASE');
  if (!holds.surplus) remove.push('SURPLUS_ESIM');
  if (!(await hasDelay(tx, orderId, now))) remove.push('PURCHASE_DELAYED');
  await refreshOrderStatus(tx, orderId, { add, remove });
}
