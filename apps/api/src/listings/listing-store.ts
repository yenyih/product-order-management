// Reading and writing what a listing holds. Each takes the same statements for any number of
// variations.
import { type Channel, type Decimal, type Destination, money } from '@esim/domain';
import { CHANNEL_PREFIX } from '../channel-prefix.js';
import type { Tx } from '../db/transaction.js';
import { priceOf, type Setting } from '../pricing/price-book.js';
import type { ListingContents, OfferedProduct } from './listing-rules.js';

/** Those that exist, by id. `exceptListingId` doesn't count as the listing that has a product. */
export async function readOffered(
  tx: Tx,
  channel: Channel,
  productIds: string[],
  setting: Setting,
  exceptListingId: string | null,
): Promise<Map<string, OfferedProduct>> {
  const rows = await tx.$queryRaw<
    (Omit<OfferedProduct, 'netPriceUsd' | 'priceMyr' | 'takenBy'> & {
      netPriceUsd: string;
      overrideMyr: string | null;
      listingId: string | null;
      listingTitle: string;
    })[]
  >`
    SELECT p.id, p."productCode", d.code AS destination, p.type::text AS type, p."usageDays",
      p."dataGb", p."onSale", p."netPriceUsd"::text, cp."overrideMyr"::text, l.id AS "listingId",
      l.title AS "listingTitle"
    FROM "ProviderProduct" p
    JOIN "Destination" d ON d.id = p."destinationId"
    LEFT JOIN "ChannelPrice" cp ON cp."productId" = p.id AND cp.channel = ${channel}::"Channel"
    LEFT JOIN "ListingVariation" v ON v."productId" = p.id AND v.channel = ${channel}::"Channel"
      AND v.active AND v."listingId" IS DISTINCT FROM ${exceptListingId}::uuid
    LEFT JOIN "Listing" l ON l.id = v."listingId"
    WHERE p.id = ANY(${productIds}::uuid[])`;
  return new Map(
    rows.map(({ netPriceUsd: usd, overrideMyr, listingId, listingTitle, ...product }) => {
      const netPriceUsd = money(usd);
      const priceMyr = priceOf(setting, {
        product: { netPriceUsd },
        overrideMyr: overrideMyr === null ? null : money(overrideMyr),
      });
      const takenBy = listingId === null ? null : { id: listingId, title: listingTitle };
      return [product.id, { ...product, netPriceUsd, priceMyr, takenBy }];
    }),
  );
}

export interface StoredVariation {
  id: string;
  sku: string;
  externalSkuId: string | null;
  productId: string;
  productCode: string;
  option1: string;
  option2: string;
}

export interface StoredContents extends ListingContents {
  variations: StoredVariation[];
}

/** What a listing holds now, without what was removed, in the order that buyers see. */
export async function readContents(tx: Tx, listingId: string): Promise<StoredContents> {
  const { destinationId, productType, title, tier1Name, tier2Name, options } =
    await tx.listing.findUniqueOrThrow({
      where: { id: listingId },
      include: { options: { where: { removedAt: null }, orderBy: { position: 'asc' } } },
    });
  const variations = await tx.$queryRaw<StoredVariation[]>`
    SELECT v.id, v.sku, v."externalSkuId", v."productId", p."productCode", o1.label AS option1,
      o2.label AS option2
    FROM "ListingVariation" v
    JOIN "ListingOption" o1 ON o1.id = v."option1Id"
    JOIN "ListingOption" o2 ON o2.id = v."option2Id"
    JOIN "ProviderProduct" p ON p.id = v."productId"
    WHERE v."listingId" = ${listingId}::uuid AND v."removedAt" IS NULL
    ORDER BY o1.position, o2.position`;
  const labels = (tier: number) =>
    options.filter((option) => option.tier === tier).map(({ label }) => label);
  return {
    destinationId,
    productType,
    title,
    tier1Name,
    tier2Name,
    options1: labels(1),
    options2: labels(2),
    variations,
  };
}

/**
 * Makes the options and variations of a listing those of `contents`. What was never published is
 * deleted, and what was is marked as removed: orders refer to it. The caller holds `lockPricing`,
 * so that no one else takes the same SKUs, and the listing.
 */
export async function writeContents(
  tx: Tx,
  { id, channel, isOnSale }: { id: string; channel: Channel; isOnSale: boolean },
  { options1, options2, variations }: ListingContents,
): Promise<void> {
  const productIds = variations.map(({ productId }) => productId);
  await tx.$executeRaw`
    DELETE FROM "ListingVariation" v
    WHERE v."listingId" = ${id}::uuid AND v."publishedAt" IS NULL AND NOT v.active
      AND v."productId" <> ALL(${productIds}::uuid[])
      AND NOT EXISTS (SELECT 1 FROM "OrderItem" i WHERE i."variationId" = v.id)`;
  // All of them first, so that two can swap their places without a clash between the rows.
  await tx.$executeRaw`
    UPDATE "ListingVariation" SET "removedAt" = now(), active = false, "updatedAt" = now()
    WHERE "listingId" = ${id}::uuid AND "removedAt" IS NULL`;
  await tx.$executeRaw`
    UPDATE "ListingOption" SET "removedAt" = now(), "updatedAt" = now()
    WHERE "listingId" = ${id}::uuid AND "removedAt" IS NULL`;

  const options = [
    ...options1.map((label, position) => ({ tier: 1, label, position })),
    ...options2.map((label, position) => ({ tier: 2, label, position })),
  ];
  await tx.$executeRaw`
    INSERT INTO "ListingOption" ("listingId", tier, label, position)
    SELECT ${id}::uuid, new.* FROM unnest(${options.map(({ tier }) => tier)}::smallint[],
      ${options.map(({ label }) => label)}::text[],
      ${options.map(({ position }) => position)}::int[]) AS new(tier, label, position)
    ON CONFLICT ("listingId", tier, label) DO UPDATE
      SET position = EXCLUDED.position, "removedAt" = NULL, "updatedAt" = now()`;
  // A SKU is never used again. So a product gets the usual one, or the first free with a number.
  const written = await tx.$executeRaw`
    INSERT INTO "ListingVariation" AS old ("listingId", channel, "productId", "option1Id",
      "option2Id", sku, active, "publishedAt", "pushStatus")
    SELECT ${id}::uuid, ${channel}::"Channel", p.id, o1.id, o2.id, free.sku, ${isOnSale}::boolean,
      CASE WHEN ${isOnSale}::boolean THEN now() END,
      (CASE WHEN ${channel} = 'WEBSITE' THEN 'SYNCED' ELSE 'PENDING' END)::"PushStatus"
    FROM unnest(${productIds}::uuid[], ${variations.map(({ option1 }) => option1)}::text[],
      ${variations.map(({ option2 }) => option2)}::text[]) AS new(product, option1, option2)
    JOIN "ProviderProduct" p ON p.id = new.product
    JOIN "ListingOption" o1
      ON o1."listingId" = ${id}::uuid AND o1.tier = 1 AND o1.label = new.option1
    JOIN "ListingOption" o2
      ON o2."listingId" = ${id}::uuid AND o2.tier = 2 AND o2.label = new.option2
    CROSS JOIN LATERAL (
      SELECT each.sku
      FROM generate_series(1, 2 + (
        SELECT count(*)::int FROM "ListingVariation" used
        WHERE used."productId" = p.id AND used.channel = ${channel}::"Channel")) number
      CROSS JOIN LATERAL (
        SELECT ${`${CHANNEL_PREFIX[channel]}-`}::text || p."productCode" ||
          CASE WHEN number > 1 THEN '-' || number ELSE '' END AS sku) each
      WHERE NOT EXISTS (SELECT 1 FROM "ListingVariation" used WHERE used.sku = each.sku)
      ORDER BY number LIMIT 1
    ) free
    ON CONFLICT ("listingId", "productId") DO UPDATE SET "option1Id" = EXCLUDED."option1Id",
      "option2Id" = EXCLUDED."option2Id", active = EXCLUDED.active, "removedAt" = NULL,
      "publishedAt" = COALESCE(old."publishedAt", EXCLUDED."publishedAt"), "updatedAt" = now()`;
  if (written !== variations.length) throw new Error('Not every variation could be saved');
  await tx.$executeRaw`
    DELETE FROM "ListingOption" o
    WHERE o."listingId" = ${id}::uuid AND o."removedAt" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "ListingVariation" v WHERE v."option1Id" = o.id)
      AND NOT EXISTS (SELECT 1 FROM "ListingVariation" v WHERE v."option2Id" = o.id)`;
}

/** The prices of the variations that each listing holds now. */
export async function readPrices(
  tx: Tx,
  listingIds: string[],
  setting: Setting,
): Promise<Map<string, Decimal[]>> {
  const rows = await tx.$queryRaw<
    { listingId: string; netPriceUsd: string; overrideMyr: string | null }[]
  >`
    SELECT v."listingId", p."netPriceUsd"::text, cp."overrideMyr"::text
    FROM "ListingVariation" v
    JOIN "ProviderProduct" p ON p.id = v."productId"
    LEFT JOIN "ChannelPrice" cp ON cp.channel = v.channel AND cp."productId" = v."productId"
    WHERE v."listingId" = ANY(${listingIds}::uuid[]) AND v."removedAt" IS NULL`;
  const prices = new Map(listingIds.map((id): [string, Decimal[]] => [id, []]));
  for (const { listingId, netPriceUsd, overrideMyr } of rows) {
    const price = priceOf(setting, {
      product: { netPriceUsd: money(netPriceUsd) },
      overrideMyr: overrideMyr === null ? null : money(overrideMyr),
    });
    prices.get(listingId)!.push(price);
  }
  return prices;
}

/** How many prices of a listing its marketplace doesn't have. */
export interface Pushes {
  /** Refused, or given up after 24 hours without an answer. Not sent again by themselves. */
  refused: number;
  /** Sent soon, or held back while the listing is over a limit. */
  pending: number;
}

/** Of the variations that each listing sells now. */
export async function readPushes(tx: Tx, listingIds: string[]): Promise<Map<string, Pushes>> {
  const rows = await tx.$queryRaw<(Pushes & { listingId: string })[]>`
    SELECT "listingId", count(*) FILTER (WHERE "pushStatus" = 'FAILED')::int AS refused,
      count(*) FILTER (WHERE "pushStatus" = 'PENDING')::int AS pending
    FROM "ListingVariation"
    WHERE "listingId" = ANY(${listingIds}::uuid[]) AND active
    GROUP BY "listingId"`;
  return new Map(rows.map(({ listingId, ...pushes }) => [listingId, pushes]));
}

/** Null if there is none with this id. */
export async function readDestinationCode(tx: Tx, id: string): Promise<Destination | null> {
  const row = await tx.destination.findUnique({ where: { id }, select: { code: true } });
  return row && (row.code as Destination);
}

