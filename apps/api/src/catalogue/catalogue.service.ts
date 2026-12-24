import { Injectable } from '@nestjs/common';
import {
  DESTINATION_COUNTRY_CODES,
  DESTINATION_NAMES,
  type Destination,
  type ProviderProductInput,
} from '@esim/domain';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';

export type SyncResult = { inserted: number; costChanged: number; delisted: number };

@Injectable()
export class CatalogueService {
  constructor(private readonly db: PrismaService) {}

  /**
   * Makes the stored products match `products`, the provider's whole catalogue. A product missing
   * from it goes off sale but keeps its row, unless it is in `rejectedCodes`: the provider still
   * lists it, but we couldn't read it. Rows that already match aren't written, so `lastSyncedAt`
   * is when a sync last changed the product.
   */
  async upsertProducts(
    products: ProviderProductInput[],
    rejectedCodes: string[] = [],
  ): Promise<SyncResult> {
    if (products.length === 0) {
      throw new Error('The catalogue is empty: refusing to take every product off sale');
    }
    return this.db.runInTransaction(async (tx) => {
      // One sync at a time, so the costs read below can't be out of date when they are replaced.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('catalogue-sync'))`;
      await addDestinations(tx);
      const { inserted, costChanged } = await writeProducts(tx, products);
      const present = [...products.map((product) => product.productCode), ...rejectedCodes];
      const delisted = await delist(tx, present);
      return { inserted, costChanged, delisted };
    });
  }
}

async function addDestinations(tx: Tx): Promise<void> {
  await tx.destination.createMany({
    data: Object.entries(DESTINATION_NAMES).map(([code, name]) => ({
      code,
      name,
      countryCodes: DESTINATION_COUNTRY_CODES[code as Destination],
    })),
    skipDuplicates: true,
  });
}

/** Takes every product not in `present` off sale, locking them in id order first. */
async function delist(tx: Tx, present: string[]): Promise<number> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "ProviderProduct"
    WHERE "onSale" AND "productCode" <> ALL(${present}::text[])
    ORDER BY id FOR UPDATE`;
  // Runs even with nothing to do, so a sync always sends the same statements.
  return tx.$executeRaw`
    UPDATE "ProviderProduct" SET "onSale" = false, "updatedAt" = now()
    WHERE id = ANY(${rows.map((row) => row.id)}::uuid[])`;
}

/** Inserts new products, updates changed ones and records their cost changes. */
async function writeProducts(
  tx: Tx,
  products: ProviderProductInput[],
): Promise<Omit<SyncResult, 'delisted'>> {
  const column = <T>(value: (product: ProviderProductInput) => T) => products.map(value);

  // `old` sees the table as it was before this statement. Rows are written in code order.
  const [counts] = await tx.$queryRaw<[Omit<SyncResult, 'delisted'>]>`
    WITH input AS (
      SELECT * FROM unnest(
        ${column((p) => p.productCode)}::text[],
        ${column((p) => p.destination)}::text[],
        ${column((p) => p.type)}::text[],
        ${column((p) => p.netPriceUsd.toFixed())}::text[],
        ${column((p) => p.usageDays)}::int[],
        ${column((p) => p.validityDays)}::int[],
        ${column((p) => p.dataGb)}::int[],
        ${column((p) => p.isUnlimited)}::boolean[],
        ${column((p) => p.cardType ?? null)}::text[],
        ${column((p) => JSON.stringify(p.raw))}::text[]
      ) AS t(code, destination, type, price, usage_days, validity_days, data_gb, unlimited,
             card_type, raw)
    ),
    old AS (SELECT "productCode", "netPriceUsd" FROM "ProviderProduct"),
    written AS (
      INSERT INTO "ProviderProduct" AS p (
        "productCode", "destinationId", type, "netPriceUsd", "usageDays", "validityDays",
        "dataGb", "isUnlimited", "cardType", raw
      )
      SELECT i.code, d.id, i.type::"ProductType", i.price::numeric(12, 2), i.usage_days,
             i.validity_days, i.data_gb, i.unlimited, i.card_type, i.raw::jsonb
      FROM input i JOIN "Destination" d ON d.code = i.destination
      ORDER BY i.code
      ON CONFLICT ("productCode") DO UPDATE SET
        "destinationId" = EXCLUDED."destinationId",
        type = EXCLUDED.type,
        "netPriceUsd" = EXCLUDED."netPriceUsd",
        "usageDays" = EXCLUDED."usageDays",
        "validityDays" = EXCLUDED."validityDays",
        "dataGb" = EXCLUDED."dataGb",
        "isUnlimited" = EXCLUDED."isUnlimited",
        "cardType" = EXCLUDED."cardType",
        raw = EXCLUDED.raw,
        "onSale" = true,
        "lastSyncedAt" = now(),
        "updatedAt" = now()
      WHERE (p."destinationId", p.type, p."netPriceUsd", p."usageDays", p."validityDays",
             p."dataGb", p."isUnlimited", p."cardType", p.raw, p."onSale")
        IS DISTINCT FROM
            (EXCLUDED."destinationId", EXCLUDED.type, EXCLUDED."netPriceUsd",
             EXCLUDED."usageDays", EXCLUDED."validityDays", EXCLUDED."dataGb",
             EXCLUDED."isUnlimited", EXCLUDED."cardType", EXCLUDED.raw, true)
      RETURNING id, "productCode", "netPriceUsd"
    ),
    repriced AS (
      INSERT INTO "ProviderCostChange" ("productId", "oldUsd", "newUsd")
      SELECT w.id, o."netPriceUsd", w."netPriceUsd"
      FROM written w JOIN old o USING ("productCode")
      WHERE w."netPriceUsd" <> o."netPriceUsd"
      RETURNING id
    )
    SELECT
      (SELECT count(*) FROM written w
        WHERE NOT EXISTS (SELECT 1 FROM old o WHERE o."productCode" = w."productCode")
      )::int AS inserted,
      (SELECT count(*) FROM repriced)::int AS "costChanged"`;
  return counts;
}
