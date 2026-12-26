import { readFileSync } from 'node:fs';
import {
  DEFAULT_LIMITS,
  type ProviderProductInput,
  buildListings,
  defaultPrice,
  money,
  parseCatalogue,
  splitCatalogue,
  toText,
} from '@esim/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CatalogueService } from '../src/catalogue/catalogue.service.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { seed } from '../src/seed.js';
import { type TestApp, startTestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';

const json = JSON.parse(
  readFileSync(new URL('../../../data/provider-products.json', import.meta.url), 'utf8'),
) as { data: { list: Record<string, unknown>[] } };
const all = splitCatalogue(json).products;

const target = all.find((product) => toText(product.netPriceUsd) === '10.64')!;
const withCost = (usd: string): ProviderProductInput[] =>
  all.map((product) => (product === target ? { ...product, netPriceUsd: money(usd) } : product));

/** How many statements in this file's database are waiting for a lock. */
async function waitingForLocks(db: PrismaService): Promise<number> {
  const [row] = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'`;
  return row!.n;
}

describe('CatalogueService.upsertProducts', () => {
  let testApp: TestApp;
  let db: PrismaService;
  let catalogue: CatalogueService;

  beforeAll(async () => {
    testApp = await startTestApp();
    db = testApp.db;
    catalogue = new CatalogueService(db);
  });
  afterAll(() => testApp?.close());

  const sync = (products: ProviderProductInput[], rejected?: string[]) =>
    catalogue.upsertProducts(products, rejected);
  const none = { inserted: 0, costChanged: 0, delisted: 0 };
  /** xmin changes whenever PostgreSQL writes a row, even with the same values. */
  const rowVersions = () =>
    db.$queryRaw`SELECT "productCode", xmin::text, "updatedAt", "lastSyncedAt"
                 FROM "ProviderProduct" ORDER BY "productCode"`;
  const find = (productCode: string) =>
    db.providerProduct.findUniqueOrThrow({
      where: { productCode },
      include: { destination: true, costChanges: { orderBy: { id: 'asc' } } },
    });
  const costChanges = async () =>
    (await find(target.productCode)).costChanges.map((change) => [
      toText(change.oldUsd),
      toText(change.newUsd),
    ]);

  it('inserts the whole catalogue', async () => {
    expect(await sync(all)).toEqual({ inserted: 570, costChanged: 0, delisted: 0 });

    const hk = all.find((p) => p.destination === 'HK_MO' && p.dataGb === 100)!;
    const stored = await find(hk.productCode);
    expect(stored).toMatchObject({
      type: 'DAILY_PACK',
      usageDays: hk.usageDays,
      validityDays: hk.validityDays,
      dataGb: 100,
      isUnlimited: false,
      cardType: null,
      onSale: true,
      raw: hk.raw,
      destination: { code: 'HK_MO', name: 'Hong Kong & Macau', countryCodes: ['HK', 'MO'] },
    });
    expect(toText(stored.netPriceUsd)).toBe(toText(hk.netPriceUsd));
  });

  it('touches no row when nothing differs', async () => {
    const before = await rowVersions();
    expect(await sync(all)).toEqual(none);
    expect(await rowVersions()).toEqual(before);
  });

  it('records a cost change', async () => {
    expect(await sync(withCost('11.00'))).toEqual({ ...none, costChanged: 1 });
    expect(await db.providerCostChange.count()).toBe(1);
    expect(await costChanges()).toEqual([['10.64', '11.00']]);
    expect(toText((await find(target.productCode)).netPriceUsd)).toBe('11.00');
  });

  it('delists a missing product, keeps its row, and brings it back', async () => {
    const gone = all.at(-1)!.productCode;
    const without = withCost('11.00').filter((p) => p.productCode !== gone);

    expect(await sync(without)).toEqual({ ...none, delisted: 1 });
    expect((await find(gone)).onSale).toBe(false);
    expect(await sync(without)).toEqual(none);
    expect(await db.providerProduct.count()).toBe(570);

    expect(await sync(withCost('11.00'))).toEqual(none);
    expect((await find(gone)).onSale).toBe(true);
  });

  it('never delists a rejected product', async () => {
    const [kept, ...rest] = withCost('11.00');
    expect(await sync(rest, [kept!.productCode])).toEqual(none);
    expect((await find(kept!.productCode)).onSale).toBe(true);
  });

  it('refuses an empty list instead of delisting everything', async () => {
    await expect(sync([])).rejects.toThrow('empty');
    await expect(sync([], ['X'])).rejects.toThrow('empty');
    expect(await db.providerProduct.count({ where: { onSale: true } })).toBe(570);
  });

  it('keeps old and new costs right when two syncs run at once', async () => {
    await db.providerCostChange.deleteMany();
    // Holding the row makes both syncs start before either can write it.
    const both = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ProviderProduct"
                         WHERE "productCode" = ${target.productCode} FOR UPDATE`;
      const syncs = Promise.all([sync(withCost('12.00')), sync(withCost('13.00'))]);
      await vi.waitFor(async () => expect(await waitingForLocks(db)).toBe(2), { interval: 20 });
      return { syncs };
    });

    expect(await both.syncs).toEqual([
      { ...none, costChanged: 1 },
      { ...none, costChanged: 1 },
    ]);
    const [first, second] = await costChanges();
    expect(first![0]).toBe('11.00');
    expect(second![0]).toBe(first![1]);
    expect(toText((await find(target.productCode)).netPriceUsd)).toBe(second![1]);
  });

  it('sends as many statements for one product as for all of them', async () => {
    const full = await countQueries(() => sync(all));
    const one = await countQueries(() => sync(all.slice(0, 1)));
    expect(full.count).toBe(one.count);
  });
});

describe('delisting', () => {
  let testApp: TestApp;
  let db: PrismaService;

  beforeAll(async () => {
    testApp = await startTestApp();
    db = testApp.db;
  });
  afterAll(() => testApp?.close());

  it('locks the products it takes off sale in id order', async () => {
    const catalogue = new CatalogueService(db);
    await catalogue.upsertProducts(all.slice(0, 3));
    const [low, high, kept] = await db.providerProduct.findMany({ orderBy: { id: 'asc' } });
    // Writing the lowest id again moves it behind the others, so a plain UPDATE, which locks
    // rows as it finds them, would reach the higher id first.
    await db.providerProduct.update({ where: { id: low!.id }, data: { onSale: true } });
    const inTableOrder = await db.$queryRaw<{ id: string }[]>`
      SELECT id FROM "ProviderProduct" WHERE id IN (${low!.id}::uuid, ${high!.id}::uuid)
      ORDER BY ctid`;
    expect(inTableOrder.map((row) => row.id)).toEqual([high!.id, low!.id]);

    const keep = all.filter((product) => product.productCode === kept!.productCode);
    const held = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ProviderProduct" WHERE id = ${low!.id}::uuid FOR UPDATE`;
      const sync = catalogue.upsertProducts(keep);
      await vi.waitFor(async () => expect(await waitingForLocks(db)).toBe(1), { interval: 20 });
      const free = await db.$queryRaw<{ id: string }[]>`
        SELECT id FROM "ProviderProduct" WHERE id = ${high!.id}::uuid FOR UPDATE SKIP LOCKED`;
      return { sync, free };
    });

    expect(await held.sync).toEqual({ inserted: 0, costChanged: 0, delisted: 2 });
    expect(held.free).toEqual([{ id: high!.id }]);
  });
});

describe('seed', () => {
  let testApp: TestApp;
  let db: PrismaService;

  beforeAll(async () => {
    testApp = await startTestApp();
    db = testApp.db;
  });
  afterAll(() => testApp?.close());

  const rowVersions = () => db.$queryRaw`
    SELECT 'Destination' AS t, id, xmin::text FROM "Destination"
    UNION ALL SELECT 'ProviderProduct', id, xmin::text FROM "ProviderProduct"
    UNION ALL SELECT 'ProviderCostChange', id, xmin::text FROM "ProviderCostChange"
    UNION ALL SELECT 'PricingSetting', id, xmin::text FROM "PricingSetting"
    UNION ALL SELECT 'Listing', id, xmin::text FROM "Listing"
    UNION ALL SELECT 'ListingOption', id, xmin::text FROM "ListingOption"
    UNION ALL SELECT 'ListingVariation', id, xmin::text FROM "ListingVariation"
    UNION ALL SELECT 'ChannelConfig', NULL, concat(channel::text, xmin::text) FROM "ChannelConfig"
    ORDER BY 1, 2, 3`;

  it('refuses a catalogue with a bad row and writes nothing', async () => {
    const [first, ...rest] = json.data.list;
    const bad = { data: { list: [{ ...first, netPrice: -1 }, ...rest] } };
    await expect(seed(db, bad)).rejects.toThrow('netPrice');
    expect(await db.providerProduct.count()).toBe(0);
    expect(await db.channelConfig.count()).toBe(0);
  });

  it('fills an empty database, and changes nothing the second time', async () => {
    await seed(db, json);
    const before = await rowVersions();
    await seed(db, json);
    expect(await rowVersions()).toEqual(before);

    expect(await db.destination.count()).toBe(5);
    expect(await db.providerProduct.count()).toBe(570);
    expect(await db.listing.count()).toBe(57);
    const active = await db.listingVariation.groupBy({
      by: ['channel'],
      where: { active: true },
      _count: true,
    });
    expect(Object.fromEntries(active.map((row) => [row.channel, row._count]))).toEqual({
      SHOPEE: 570,
      LAZADA: 570,
      WEBSITE: 570,
    });
  });

  it('seeds the channel limits and the pricing rule', async () => {
    const configs = await db.channelConfig.findMany();
    const byChannel = Object.fromEntries(
      configs.map((c) => [
        c.channel,
        [c.maxTiers, c.maxVariations, c.maxPriceRatio?.toString() ?? null, +c.estimatedFeePct],
      ]),
    );
    const limits = (channel: keyof typeof DEFAULT_LIMITS, fee: number) => {
      const { maxTiers, maxVariations, maxPriceRatio } = DEFAULT_LIMITS[channel];
      return [maxTiers, maxVariations, maxPriceRatio?.toString() ?? null, fee];
    };
    expect(byChannel).toEqual({
      SHOPEE: limits('SHOPEE', 10),
      LAZADA: limits('LAZADA', 10),
      WEBSITE: limits('WEBSITE', 0),
    });
    const [setting, ...others] = await db.pricingSetting.findMany();
    expect(others).toEqual([]);
    expect(toText(setting!.markup)).toBe('1.50');
    expect(toText(setting!.usdMyrRate)).toBe('4.00');
    expect(setting!.createdById).toBeNull();
  });

  it('builds the listings the domain describes, live and already pushed', async () => {
    const rule = { markup: money('1.5'), usdMyrRate: money('4.00') };
    const products = parseCatalogue(json);
    const prefixes = { SHOPEE: 'SHP', LAZADA: 'LZD', WEBSITE: 'WEB' } as const;
    const stored = await db.listing.findMany({
      include: {
        destination: true,
        options: { orderBy: [{ tier: 'asc' }, { position: 'asc' }] },
        variations: { include: { product: true, option1: true, option2: true } },
      },
    });

    for (const channel of ['SHOPEE', 'LAZADA', 'WEBSITE'] as const) {
      const prefix = prefixes[channel];
      for (const draft of buildListings(channel, products, rule)) {
        const listing = stored.find((l) => l.channel === channel && l.title === draft.title)!;
        expect(listing).toMatchObject({
          productType: draft.type,
          destination: { code: draft.destination },
          status: 'LIVE',
          tier1Name: 'Data',
          tier2Name: 'Days',
          externalItemId:
            channel === 'WEBSITE' ? null : expect.stringMatching(`^${prefix}-ITEM-\\d{3}$`),
        });

        const labels = (tier: number) =>
          listing.options.filter((o) => o.tier === tier).map((o) => o.label);
        const days = [...new Set(draft.variations.map((v) => v.option2))];
        expect(labels(1)).toEqual([...new Set(draft.variations.map((v) => v.option1))]);
        expect(labels(2)).toEqual(days.sort((a, b) => parseInt(a, 10) - parseInt(b, 10)));
        expect(listing.options.map((o) => o.position)).toEqual(
          [labels(1), labels(2)].flatMap((tier) => tier.map((_, position) => position)),
        );

        expect(listing.variations).toHaveLength(draft.variations.length);
        for (const { productCode, option1, option2 } of draft.variations) {
          const variation = listing.variations.find((v) => v.product.productCode === productCode)!;
          expect(variation).toMatchObject({
            sku: `${prefix}-${productCode}`,
            externalSkuId: channel === 'WEBSITE' ? null : `${prefix}-SKU-${productCode}`,
            active: true,
            pushStatus: 'SYNCED',
            option1: { tier: 1, label: option1 },
            option2: { tier: 2, label: option2 },
          });
          expect(toText(variation.lastPushedPriceMyr!)).toBe(
            toText(defaultPrice(variation.product.netPriceUsd, rule)),
          );
        }
      }
    }
    const ids = stored.filter((l) => l.channel !== 'WEBSITE').map((l) => l.externalItemId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('leaves later changes alone', async () => {
    const [listing] = await db.listing.findMany({ where: { channel: 'SHOPEE' }, take: 1 });
    await db.listing.update({
      where: { id: listing!.id },
      data: { title: 'Renamed by staff', status: 'ARCHIVED' },
    });
    await db.listingVariation.updateMany({
      where: { listingId: listing!.id },
      data: { active: false },
    });
    await db.channelConfig.update({ where: { channel: 'SHOPEE' }, data: { maxVariations: 40 } });
    await db.pricingSetting.create({ data: { markup: '2', usdMyrRate: '4.5' } });
    // As a later provider sync would leave it.
    await new CatalogueService(db).upsertProducts(withCost('11.00').slice(0, -1));
    const before = await rowVersions();

    await seed(db, json);

    expect(await rowVersions()).toEqual(before);
  });

  it('sends as many statements for one product as for all of them', async () => {
    const [full, one] = await Promise.all([startTestApp(), startTestApp()]);
    try {
      const fullCount = (await countQueries(() => seed(full.db, json))).count;
      const small = { data: { list: json.data.list.slice(0, 1) } };
      const oneCount = (await countQueries(() => seed(one.db, small))).count;
      expect(oneCount).toBe(fullCount);
    } finally {
      await Promise.all([full.close(), one.close()]);
    }
  });
});
