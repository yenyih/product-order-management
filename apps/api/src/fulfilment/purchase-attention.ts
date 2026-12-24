import type { Tx } from '../db/transaction.js';
import { Prisma } from '../generated/prisma/client.js';
import {
  type AttentionReason,
  raise,
  type RaisedReason,
  refreshOrderStatus,
} from '../orders/order-status.js';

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

/** Codes that follow from the order's units and purchases, which say what they are about. */
type PurchaseReason = 'PURCHASE_FAILED' | 'LATE_PURCHASE' | 'SURPLUS_ESIM';

/**
 * Saves the order's status after a change to its purchases, with `add` and without the reasons
 * that no longer hold.
 */
export async function refreshOrder(
  tx: Tx,
  orderId: string,
  now: Date,
  add: (PurchaseReason | RaisedReason)[] = [],
): Promise<void> {
  const [found] = await tx.$queryRaw<
    [{ failed: boolean; failures: string[]; late: string[]; surplus: string[] }]
  >`
    WITH unit AS (
      SELECT u.id, u.status FROM "EsimUnit" u JOIN "OrderItem" i ON i.id = u."orderItemId"
      WHERE i."orderId" = ${orderId}::uuid
    ), purchase AS (
      SELECT p.id, p.status, p."boughtLateAt", p."resolvedAt"
      FROM "EsimPurchase" p JOIN unit ON unit.id = p."unitId"
    )
    SELECT EXISTS (SELECT 1 FROM unit WHERE status = 'FAILED') AS failed,
      ARRAY(SELECT id || ' ' || COALESCE("resolvedAt"::text, '') FROM purchase
            WHERE status = 'FAILED' ORDER BY id) AS failures,
      ARRAY(SELECT id::text FROM purchase WHERE "boughtLateAt" IS NOT NULL ORDER BY id) AS late,
      ARRAY(SELECT id::text FROM purchase
            WHERE status = 'SURPLUS' AND "boughtLateAt" IS NULL ORDER BY id) AS surplus`;
  const remove: AttentionReason[] = [];
  if (!found.failed) remove.push('PURCHASE_FAILED');
  if (found.late.length === 0) remove.push('LATE_PURCHASE');
  if (found.surplus.length === 0) remove.push('SURPLUS_ESIM');
  if (!(await hasDelay(tx, orderId, now))) remove.push('PURCHASE_DELAYED');
  const about: Record<PurchaseReason, string[]> = {
    PURCHASE_FAILED: found.failures,
    LATE_PURCHASE: found.late,
    SURPLUS_ESIM: found.surplus,
  };
  const reasons = add.map((reason) =>
    typeof reason === 'string' ? raise(reason, about[reason]) : reason,
  );
  await refreshOrderStatus(tx, orderId, { add: reasons, remove });
}
