import type { Tx } from './transaction.js';

// Lock tables in this order and never go back: Order, Listing, EsimUnit, EsimPurchase, Refund,
// RefundLine. Within a table each function locks in id order, so callers that pass the same ids
// in different orders wait for each other instead of deadlocking.
//
// Each returns the ids it locked, in order. Ids that don't exist are left out.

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
