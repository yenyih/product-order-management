// What an empty database starts with. Each step only adds what is missing, so running the seed
// again keeps every later change. Add sample orders as a further step.
import {
  type CatalogueProduct,
  type Channel,
  DEFAULT_LIMITS,
  type ProviderProductInput,
  buildListings,
  money,
  parseCatalogue,
  splitCatalogue,
} from '@esim/domain';
import { hashPassword } from './auth/passwords.js';
import { CatalogueService } from './catalogue/catalogue.service.js';
import { CHANNEL_PREFIX } from './channel-prefix.js';
import { seedPasswords } from './config.js';
import type { PrismaService } from './db/prisma.service.js';
import type { Tx } from './db/transaction.js';
import type { Role } from './generated/prisma/client.js';

const PRICING = { markup: money('1.5'), usdMyrRate: money('4.00') };

/** In the order their listings are numbered. */
const CHANNELS: Record<Channel, { estimatedFeePct: string; external: boolean }> = {
  SHOPEE: { estimatedFeePct: '10', external: true },
  LAZADA: { estimatedFeePct: '10', external: true },
  // Our own site: nothing to push to, so no external ids.
  WEBSITE: { estimatedFeePct: '0', external: false },
};
const CHANNEL_NAMES = Object.keys(CHANNELS) as Channel[];

/** `catalogue` is the provider's product list response. One bad row stops the whole seed. */
export async function seed(db: PrismaService, catalogue: unknown): Promise<void> {
  const { products, rejected } = splitCatalogue(catalogue);
  if (rejected.length > 0) {
    throw new Error(`Bad catalogue:\n${rejected.map(({ reason }) => reason).join('\n')}`);
  }
  await db.runInTransaction(async (tx) => {
    await seedProducts(db, tx, products);
    await seedSettings(tx);
    await seedListings(tx, parseCatalogue(catalogue));
    await seedUsers(tx);
  });
}

/** Only into an empty table: later syncs know more than the file does. */
async function seedProducts(db: PrismaService, tx: Tx, products: ProviderProductInput[]) {
  if (await tx.providerProduct.findFirst({ select: { id: true } })) return;
  // Joins this transaction.
  await new CatalogueService(db).upsertProducts(products);
}

async function seedSettings(tx: Tx) {
  await tx.channelConfig.createMany({
    data: CHANNEL_NAMES.map((channel) => {
      const { maxTiers, maxVariations, maxPriceRatio } = DEFAULT_LIMITS[channel];
      return {
        channel,
        maxTiers,
        maxVariations,
        maxPriceRatio: maxPriceRatio?.toFixed() ?? null,
        estimatedFeePct: CHANNELS[channel].estimatedFeePct,
      };
    }),
    skipDuplicates: true,
  });
  await tx.$executeRaw`
    INSERT INTO "PricingSetting" (markup, "usdMyrRate")
    SELECT ${PRICING.markup.toFixed()}::numeric, ${PRICING.usdMyrRate.toFixed()}::numeric
    WHERE NOT EXISTS (SELECT 1 FROM "PricingSetting")`;
}

/**
 * Only when there are no listings at all, as staff may have regrouped products since. They start
 * live, with the default prices already accepted by the channel.
 */
async function seedListings(tx: Tx, catalogue: CatalogueProduct[]) {
  if (await tx.listing.findFirst({ select: { id: true } })) return;

  const destinations = await tx.destination.findMany({ select: { id: true, code: true } });
  const destinationIds = new Map(destinations.map((d) => [d.code, d.id]));
  const products = await tx.providerProduct.findMany({ select: { id: true, productCode: true } });
  const productIds = new Map(products.map((p) => [p.productCode, p.id]));
  const usageDays = new Map(catalogue.map((p) => [p.productCode, p.usageDays]));
  const drafts = CHANNEL_NAMES.flatMap((channel) => buildListings(channel, catalogue, PRICING));

  // A title is unique within a channel, which is how the new ids are matched to their drafts.
  const key = (channel: Channel, title: string) => JSON.stringify([channel, title]);
  const listings = await tx.listing.createManyAndReturn({
    data: drafts.map((draft, index) => {
      const { external } = CHANNELS[draft.channel];
      const prefix = CHANNEL_PREFIX[draft.channel];
      return {
        channel: draft.channel,
        destinationId: destinationIds.get(draft.destination)!,
        productType: draft.type,
        title: draft.title,
        tier1Name: draft.tier1Name,
        tier2Name: draft.tier2Name,
        status: 'LIVE' as const,
        externalItemId: external ? `${prefix}-ITEM-${String(index + 1).padStart(3, '0')}` : null,
      };
    }),
    select: { id: true, channel: true, title: true },
  });
  const listingIds = new Map(listings.map((l) => [key(l.channel, l.title), l.id]));
  const withIds = drafts.map((draft) => ({
    ...draft,
    listingId: listingIds.get(key(draft.channel, draft.title))!,
  }));

  const options = await tx.listingOption.createManyAndReturn({
    data: withIds.flatMap(({ listingId, variations }) => {
      // Data sizes already come in order. Days restart for each size, so they are sorted.
      const byDays = [...variations].sort(
        (a, b) => usageDays.get(a.productCode)! - usageDays.get(b.productCode)!,
      );
      const tiers = [variations.map((v) => v.option1), byDays.map((v) => v.option2)];
      return tiers.flatMap((labels, tier) =>
        [...new Set(labels)].map((label, position) => ({
          listingId,
          tier: tier + 1,
          label,
          position,
        })),
      );
    }),
    select: { id: true, listingId: true, tier: true, label: true },
  });
  const optionKey = (listingId: string, tier: number, label: string) =>
    JSON.stringify([listingId, tier, label]);
  const optionIds = new Map(options.map((o) => [optionKey(o.listingId, o.tier, o.label), o.id]));

  await tx.listingVariation.createMany({
    data: withIds.flatMap(({ listingId, channel, variations }) => {
      const { external } = CHANNELS[channel];
      const prefix = CHANNEL_PREFIX[channel];
      return variations.map(({ productCode, option1, option2, priceMyr }) => ({
        listingId,
        channel,
        productId: productIds.get(productCode)!,
        option1Id: optionIds.get(optionKey(listingId, 1, option1))!,
        option2Id: optionIds.get(optionKey(listingId, 2, option2))!,
        sku: `${prefix}-${productCode}`,
        externalSkuId: external ? `${prefix}-SKU-${productCode}` : null,
        pushStatus: 'SYNCED' as const,
        lastPushedPriceMyr: priceMyr.toFixed(2),
      }));
    }),
  });
}

const STAFF: Record<Role, { email: string; name: string }> = {
  ADMIN: { email: 'admin@example.com', name: 'Admin' },
  OPERATIONS: { email: 'operations@example.com', name: 'Operations' },
  FINANCE: { email: 'finance@example.com', name: 'Finance' },
};

/** One user per role, only when there is no user at all. */
async function seedUsers(tx: Tx) {
  if (await tx.user.findFirst({ select: { id: true } })) return;
  const passwords = seedPasswords();
  const users = await Promise.all(
    (Object.keys(STAFF) as Role[]).map(async (role) => ({
      ...STAFF[role],
      role,
      passwordHash: await hashPassword(passwords[role]),
    })),
  );
  await tx.user.createMany({ data: users });
}
