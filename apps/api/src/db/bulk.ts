import type { EsimPurchase, PurchaseStatus, UnitStatus } from '../generated/prisma/client.js';
import type { Tx } from './transaction.js';

// Lock tables in this order and never go back: Order, Listing, EsimUnit, EsimPurchase, Refund,
// RefundLine. Within a table each function locks in id order, so callers that pass the same ids
// in different orders wait for each other instead of deadlocking.
//
// Each returns what it locked, in id order. Ids that don't exist are left out.

type Row = { id: string };
const idsOf = (rows: Row[]) => rows.map((row) => row.id);

export async function lockOrders(tx: Tx, ids: string[]): Promise<string[]> {
  return idsOf(await tx.$queryRaw<Row[]>`
    SELECT id FROM "Order" WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`);
}

export async function lockListings(tx: Tx, ids: string[]): Promise<string[]> {
  return idsOf(await tx.$queryRaw<Row[]>`
    SELECT id FROM "Listing" WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`);
}

export async function lockUnits(tx: Tx, ids: string[]): Promise<string[]> {
  return idsOf(await tx.$queryRaw<Row[]>`
    SELECT id FROM "EsimUnit" WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`);
}

/** Locks and returns every purchase of one unit, the first attempt first. Lock the unit first. */
export async function lockUnitPurchases(tx: Tx, unitId: string): Promise<EsimPurchase[]> {
  await tx.$queryRaw`
    SELECT id FROM "EsimPurchase" WHERE "unitId" = ${unitId}::uuid ORDER BY id FOR UPDATE`;
  return tx.esimPurchase.findMany({ where: { unitId }, orderBy: { attemptNo: 'asc' } });
}

/** Locks and returns every unit of one order. Lock the order first. */
export function lockOrderUnits(
  tx: Tx,
  orderId: string,
): Promise<{ id: string; orderItemId: string; status: UnitStatus; deliveryHold: boolean }[]> {
  return tx.$queryRaw`
    SELECT u.id, u."orderItemId", u.status, u."deliveryHold" FROM "EsimUnit" u JOIN "OrderItem" i ON i.id = u."orderItemId"
    WHERE i."orderId" = ${orderId}::uuid ORDER BY u.id FOR UPDATE OF u`;
}

/** Locks and returns every purchase of one order. Lock its units first. */
export function lockOrderPurchases(
  tx: Tx,
  orderId: string,
): Promise<{ id: string; unitId: string; status: PurchaseStatus }[]> {
  return tx.$queryRaw`
    SELECT p.id, p."unitId", p.status FROM "EsimPurchase" p
    JOIN "EsimUnit" u ON u.id = p."unitId" JOIN "OrderItem" i ON i.id = u."orderItemId"
    WHERE i."orderId" = ${orderId}::uuid ORDER BY p.id FOR UPDATE OF p`;
}
