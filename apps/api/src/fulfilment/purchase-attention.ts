import type { Tx } from '../db/transaction.js';
import { Prisma } from '../generated/prisma/client.js';
import {
  type AttentionReason,
  type NewReason,
  keepOpenFacts,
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
    SELECT i."orderId" FROM (
      SELECT "unitId" FROM "EsimPurchase"
      WHERE status = 'SUBMITTED' AND "submittedAt" <= ${before}::timestamptz
      UNION ALL
      SELECT p."unitId" FROM "EsimPurchase" p JOIN "EsimUnit" u ON u.id = p."unitId"
      WHERE p.status = 'CREATED' AND p."createdAt" <= ${before}::timestamptz
        AND u.status = 'PENDING' AND NOT u."deliveryHold"
    ) late
    JOIN "EsimUnit" u ON u.id = late."unitId" JOIN "OrderItem" i ON i.id = u."orderItemId"`;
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
const PURCHASE_REASONS = ['PURCHASE_FAILED', 'LATE_PURCHASE', 'SURPLUS_ESIM'] as const;
type PurchaseReason = (typeof PURCHASE_REASONS)[number];
const isAboutPurchases = (reason: AttentionReason): reason is PurchaseReason =>
  (PURCHASE_REASONS as readonly string[]).includes(reason);

/**
 * A condition on purchase `p` of unit `u`: a refund that took its effect settles the unit, and its
 * line waits for the provider's credit or has it.
 */
const isOnRefund = Prisma.sql`(
  p.status IN ('SUBMITTED', 'SUCCEEDED') AND EXISTS (
    SELECT 1 FROM "RefundLine" l
    WHERE l."unitId" = u.id AND l.active AND l."appliedAt" IS NOT NULL
      AND l."creditStatus" <> 'NOT_NEEDED'))`;

/**
 * What to raise about purchases that the provider has just sold, if their unit is cancelled or
 * refunded: each is an eSIM that no one gets. Its refund covers it if that waits for a credit, and
 * a recorded credit settles it. Until the refund took its effect, CANCELLED_AFTER_PURCHASE covers a unit that the channel
 * cancelled after we had asked for it, but not once staff have acknowledged PURCHASE_FAILED since:
 * then everyone believes that nothing was bought.
 */
export async function soldForEndedUnits(tx: Tx, purchaseIds: string[]): Promise<RaisedReason[]> {
  const rows = await tx.$queryRaw<{ id: string; failureDisprovedAt: Date | null }[]>`
    SELECT p.id, p."failureDisprovedAt" FROM "EsimPurchase" p
    JOIN "EsimUnit" u ON u.id = p."unitId" JOIN "OrderItem" i ON i.id = u."orderItemId"
    JOIN "Order" o ON o.id = i."orderId"
    WHERE p.id = ANY(${purchaseIds}::uuid[]) AND u.status IN ('CANCELLED', 'REFUNDED')
      AND p."providerCreditUsd" IS NULL AND NOT ${isOnRefund} AND NOT (
      (o."cancelledAt" IS NOT NULL OR i."cancelledAt" IS NOT NULL)
      AND 'CANCELLED_AFTER_PURCHASE' = ANY(string_to_array(COALESCE(o."attentionReason", ''), ','))
      AND NOT EXISTS (
        SELECT 1 FROM "AttentionFact" f
        WHERE f."orderId" = o.id AND f.code = 'PURCHASE_FAILED'
          AND f."acknowledgedAt" >= LEAST(o."cancelledAt", i."cancelledAt"))
      AND NOT EXISTS (
        SELECT 1 FROM "RefundLine" l
        WHERE l."unitId" = u.id AND l.active AND l."appliedAt" IS NOT NULL))
    ORDER BY p.id`;
  return rows.map(endedUnitFact);
}

/** Names one sale: another one of the same purchase has another time. */
export const endedUnitFact = (sale: { id: string; failureDisprovedAt: Date | null }) =>
  raise('BOUGHT_FOR_ENDED_UNIT', [sale.id, sale.failureDisprovedAt]);

/** Every sale of the order's cancelled and refunded units that nothing has settled. */
async function salesOfEndedUnits(tx: Tx, orderId: string): Promise<RaisedReason[]> {
  const rows = await tx.$queryRaw<{ id: string; failureDisprovedAt: Date | null }[]>`
    SELECT p.id, p."failureDisprovedAt" FROM "EsimPurchase" p
    JOIN "EsimUnit" u ON u.id = p."unitId" JOIN "OrderItem" i ON i.id = u."orderItemId"
    WHERE i."orderId" = ${orderId}::uuid AND u.status IN ('CANCELLED', 'REFUNDED')
      AND p."providerCreditUsd" IS NULL AND NOT ${isOnRefund} AND (
      p.status IN ('SUCCEEDED', 'SURPLUS') OR p."boughtLateAt" IS NOT NULL
      OR (p.status = 'SUBMITTED' AND p."providerOrderNo" IS NOT NULL))`;
  return rows.map(endedUnitFact);
}

/**
 * Saves the order's status after a change to its purchases or refunds, with `add` and without the
 * reasons in `settled` or that no longer hold.
 */
export async function refreshOrder(
  tx: Tx,
  orderId: string,
  now: Date,
  add: (PurchaseReason | NewReason)[] = [],
  settled: AttentionReason[] = [],
): Promise<void> {
  const [found] = await tx.$queryRaw<
    [{ failed: boolean; failures: string[]; late: string[]; surplus: string[] }]
  >`
    WITH unit AS (
      SELECT u.id, u.status FROM "EsimUnit" u JOIN "OrderItem" i ON i.id = u."orderItemId"
      WHERE i."orderId" = ${orderId}::uuid
    ), purchase AS (
      SELECT p.id, p.status, p."boughtLateAt", p."failureDisprovedAt", p."resolvedAt",
             p."providerCreditUsd"
      FROM "EsimPurchase" p JOIN unit ON unit.id = p."unitId"
    )
    SELECT EXISTS (SELECT 1 FROM unit WHERE status = 'FAILED') AS failed,
      ARRAY(SELECT id || ' ' || COALESCE("resolvedAt"::text, '') FROM purchase
            WHERE status = 'FAILED' ORDER BY id) AS failures,
      ARRAY(SELECT id || ' ' || "boughtLateAt" FROM purchase
            WHERE "boughtLateAt" IS NOT NULL ORDER BY id) AS late,
      ARRAY(SELECT id || ' ' || COALESCE("failureDisprovedAt"::text, '') FROM purchase
            WHERE status = 'SURPLUS' AND "boughtLateAt" IS NULL
              AND "providerCreditUsd" IS NULL ORDER BY id) AS surplus`;
  const ended = await salesOfEndedUnits(tx, orderId);
  const remove = [...settled];
  if (!found.failed) remove.push('PURCHASE_FAILED');
  if (found.late.length === 0) remove.push('LATE_PURCHASE');
  if (found.surplus.length === 0) remove.push('SURPLUS_ESIM');
  if (!(await keepOpenFacts(tx, orderId, 'BOUGHT_FOR_ENDED_UNIT', ended))) {
    remove.push('BOUGHT_FOR_ENDED_UNIT');
  }
  if (!(await hasDelay(tx, orderId, now))) remove.push('PURCHASE_DELAYED');
  const about: Record<PurchaseReason, string[]> = {
    PURCHASE_FAILED: found.failures,
    LATE_PURCHASE: found.late,
    SURPLUS_ESIM: found.surplus,
  };
  const reasons = add.map((reason) =>
    typeof reason === 'string' && isAboutPurchases(reason) ? raise(reason, about[reason]) : reason,
  );
  await refreshOrderStatus(tx, orderId, { add: reasons, remove });
}
