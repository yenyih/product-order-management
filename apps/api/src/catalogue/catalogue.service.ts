import { Injectable } from '@nestjs/common';
import {
  DESTINATION_COUNTRY_CODES,
  DESTINATION_NAMES,
  type Destination,
  type ProviderProductInput,
} from '@esim/domain';
import { Clock } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import type { CostChange } from '../pricing/pricing.service.js';

export type SyncResult = { inserted: number; costChanged: number; delisted: number };

export interface WriteOptions {
  now: Date;
  /** Every code that the provider lists, also of rows that we couldn't read. */
  present: string[];
  /** Whether that is all of them. If not, nothing counts as missing. */
  isComplete: boolean;
  /** How long a product has to be missing before it goes off sale. 0 means at once. */
  delistAfterMs: number;
}

@Injectable()
export class CatalogueService {
  constructor(private readonly db: PrismaService) {}

  /**
   * For the seed: makes the stored products match `products`, the provider's whole catalogue, at
   * once. A product missing from it goes off sale but keeps its row, unless it is in
   * `rejectedCodes`: the provider still lists it, but we couldn't read it. It does nothing about the
   * prices that follow from new costs: that is what CatalogueSync is for.
   */
  async upsertProducts(
    products: ProviderProductInput[],
    rejectedCodes: string[] = [],
  ): Promise<SyncResult> {
    if (products.length === 0) {
      throw new Error('The catalogue is empty: refusing to take every product off sale');
    }
    return this.db.runInTransaction(async (tx) => {
      const { inserted, costChanged, delisted } = await this.write(tx, products, {
        now: await new Clock().now(tx),
        present: [...products.map((product) => product.productCode), ...rejectedCodes],
        isComplete: true,
        delistAfterMs: 0,
      });
      return { inserted, costChanged, delisted };
    });
  }

  /**
   * Saves the products, in the caller's transaction. Rows that already match aren't written, so
   * `lastSyncedAt` is when a sync last changed the product. `repriced` holds those with a new
   * cost.
   */
  async write(
    tx: Tx,
    products: ProviderProductInput[],
    { now, present, isComplete, delistAfterMs }: WriteOptions,
  ): Promise<SyncResult & { repriced: CostChange[] }> {
    // One sync at a time, so the costs read below can't be out of date when they are replaced.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('catalogue-sync'))`;
    await addDestinations(tx);
    const { inserted, repriced } = await writeProducts(tx, products);
    await tx.$executeRaw`
      UPDATE "ProviderProduct" SET "missingSince" = NULL, "updatedAt" = now()
      WHERE "missingSince" IS NOT NULL AND "productCode" = ANY(${present}::text[])`;
    const cutoff = new Date(now.getTime() - delistAfterMs);
    // Also if it finds nothing, so a sync always sends the same statements.
    const gone = await lockMissing(tx, present, isComplete, cutoff);
    const delisted = await delist(tx, gone, now, cutoff);
    return { inserted, costChanged: repriced.length, delisted, repriced };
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

/** The products on sale that are not in `present`, without those that have to wait for longer. */
async function lockMissing(
  tx: Tx,
  present: string[],
  isComplete: boolean,
  cutoff: Date,
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "ProviderProduct"
    WHERE ${isComplete}::boolean AND "onSale" AND "productCode" <> ALL(${present}::text[])
      AND ("missingSince" IS NULL OR "missingSince" <= ${cutoff}::timestamptz)
    ORDER BY id FOR UPDATE`;
  return rows.map((row) => row.id);
}

/**
 * Notes since when these products are missing, and takes those off sale that are since `cutoff` or
 * before. Returns how many that were.
 */
async function delist(tx: Tx, ids: string[], now: Date, cutoff: Date): Promise<number> {
  const missing = await tx.$queryRaw<{ onSale: boolean }[]>`
    UPDATE "ProviderProduct" SET
      "missingSince" = COALESCE("missingSince", ${now}::timestamptz),
      "onSale" = COALESCE("missingSince", ${now}::timestamptz) > ${cutoff}::timestamptz,
      "updatedAt" = now()
    WHERE id = ANY(${ids}::uuid[])
    RETURNING "onSale"`;
  return missing.filter(({ onSale }) => !onSale).length;
}

/** Inserts new products, updates changed ones and records their cost changes. */
async function writeProducts(
  tx: Tx,
  products: ProviderProductInput[],
): Promise<{ inserted: number; repriced: CostChange[] }> {
  const column = <T>(value: (product: ProviderProductInput) => T) => products.map(value);

  // `old` sees the table as it was before this statement. Rows are written in code order.
  const [written] = await tx.$queryRaw<[{ inserted: number; repriced: CostChange[] }]>`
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
      RETURNING "productId", "oldUsd"
    )
    SELECT
      (SELECT count(*) FROM written w
        WHERE NOT EXISTS (SELECT 1 FROM old o WHERE o."productCode" = w."productCode")
      )::int AS inserted,
      (SELECT COALESCE(json_agg(json_build_object(
        'productId', "productId", 'oldUsd', "oldUsd"::text)), '[]') FROM repriced) AS repriced`;
  return written;
}
