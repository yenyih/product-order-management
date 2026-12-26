import { readFileSync } from 'node:fs';
import type { PrismaService } from '../../src/db/prisma.service.js';
import type { Channel } from '../../src/generated/prisma/client.js';
import { seedDatabase } from './seed.js';
import { createUser, type Staff } from './staff.js';

export const catalogueJson = JSON.parse(
  readFileSync(new URL('../../../../data/provider-products.json', import.meta.url), 'utf8'),
) as { data: { list: Record<string, unknown>[] } };

/** From 17.28 for 1GB/4d to 113.88 for 3GB/12d on Shopee, whose limit is 7 times. */
export const CHINA = 'China Daily 1GB/2GB/3GB, 4–12 Days';

/** The seeded listings, for tests about prices. */
export async function seedPrices(db: PrismaService) {
  await seedDatabase(catalogueJson);
  await createUser(db);
  const listing = await db.listing.findFirstOrThrow({ where: { channel: 'SHOPEE', title: CHINA } });
  const variations = await db.listingVariation.findMany({
    where: { listingId: listing.id },
    include: { option1: true, option2: true },
  });
  /** By data and days, such as "1GB/4d". */
  const products = new Map(
    variations.map(({ option1, option2, productId }) => [
      `${option1.label}/${parseInt(option2.label, 10)}d`,
      productId,
    ]),
  );
  const productId = (name: string) => {
    const id = products.get(name);
    if (!id) throw new Error(`The listing has no ${name}: it has ${[...products.keys()].join()}`);
    return id;
  };
  const setting = await db.pricingSetting.findFirstOrThrow();

  return {
    shopee: listing.id,
    productId,
    productIds: [...products.values()],
    settingId: setting.id,

    /** The variation that sells a product of that listing on a channel. */
    variation: (name: string, channel: Channel = 'SHOPEE') =>
      db.listingVariation.findFirstOrThrow({
        where: { channel, productId: productId(name), active: true },
        include: { listing: true },
      }),

    /** Back to how the seed left the prices, settings, listings and events. */
    reset: async () => {
      await db.$executeRaw`
        TRUNCATE "ChannelPrice", "OutboxEvent", "AuditLog", "ProviderCostChange", "SyncCursor"`;
      await db.pricingSetting.deleteMany({ where: { id: { not: setting.id } } });
      await db.channelConfig.updateMany({
        data: { estimatedFeePct: '10', maxVariations: null, maxPriceRatio: null },
      });
      await db.channelConfig.update({
        where: { channel: 'SHOPEE' },
        data: { maxVariations: 50, maxPriceRatio: '7' },
      });
      await db.$executeRaw`
        UPDATE "ProviderProduct" SET "onSale" = true, "missingSince" = NULL, raw = row,
          "netPriceUsd" = (row->>'netPrice')::numeric
        FROM jsonb_array_elements(${JSON.stringify(catalogueJson.data.list)}::jsonb) AS row
        WHERE "productCode" = row->>'productCode'`;
      await db.$executeRaw`UPDATE "Listing" SET status = 'LIVE', "limitBreach" = false,
        "pushLeasedUntil" = NULL, "pushFailingSince" = NULL`;
      await db.$executeRaw`
        UPDATE "ListingVariation" v SET "pushStatus" = 'SYNCED', "pushError" = NULL, active = true,
          "lastPushedPriceMyr" = round(p."netPriceUsd" * 6, 2),
          "externalSkuId" = CASE v.channel WHEN 'WEBSITE' THEN NULL
            ELSE replace(v.sku, '-' || p."productCode", '-SKU-' || p."productCode") END
        FROM "ProviderProduct" p WHERE p.id = v."productId"`;
    },
  };
}

export type Prices = Awaited<ReturnType<typeof seedPrices>>;

/** Sends overrides by name, such as `{ '1GB/4d': '16.00' }`. Throws the error's body if refused. */
export const overrider =
  (staff: Staff, prices: Prices) =>
  async (
    overrides: Record<string, string | null>,
    { channel = 'SHOPEE', ...options }: { channel?: Channel; confirmBelowCost?: boolean } = {},
  ): Promise<{ changed: number }> => {
    const { status, body } = await staff.put('/admin/prices', {
      channel,
      changes: Object.entries(overrides).map(([name, overrideMyr]) => ({
        productId: prices.productId(name),
        overrideMyr,
      })),
      ...options,
    });
    if (status !== 200) throw body;
    return body;
  };
