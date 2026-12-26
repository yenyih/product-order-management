import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../src/db/prisma.service.js';
import type { Channel } from '../src/generated/prisma/client.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { createProduct } from './helpers/factories.js';
import { CHINA, overrider, type Prices, seedPrices } from './helpers/prices.js';
import { signIn, type Staff } from './helpers/staff.js';

let testApp: TestApp;
let db: PrismaService;
let prices: Prices;
let admin: Staff;
let operations: Staff;
let finance: Staff;
let set: ReturnType<typeof overrider>;

beforeAll(async () => {
  testApp = await startTestApp();
  db = testApp.db;
  prices = await seedPrices(db);
  admin = await signIn(testApp.app, db, 'ADMIN');
  operations = await signIn(testApp.app, db, 'OPERATIONS');
  finance = await signIn(testApp.app, db, 'FINANCE');
  set = overrider(admin, prices);
});

afterAll(() => testApp?.close());

beforeEach(() => prices.reset());

const events = async () =>
  (
    await db.outboxEvent.findMany({ where: { type: 'listing.prices_changed' }, orderBy: { id: 'asc' } })
  ).map(({ entityId }) => entityId);
const overrides = async () =>
  (await db.channelPrice.findMany({ orderBy: { overrideMyr: 'asc' } })).map(
    ({ channel, overrideMyr }) => [channel, overrideMyr.toFixed(2)],
  );
const statuses = async (channel: Channel) =>
  Object.fromEntries(
    (
      await db.listingVariation.groupBy({ by: ['pushStatus'], where: { channel }, _count: true })
    ).map(({ pushStatus, _count }) => [pushStatus, _count]),
  );
const setRate = async (usdMyrRate: string, more: object = {}) => {
  const { status, body } = await admin.put('/admin/settings/pricing', {
    markup: '1.5',
    usdMyrRate,
    basedOn: prices.settingId,
    ...more,
  });
  if (status !== 200) throw body;
  return body;
};
const setChannel = (channel: Channel, change: object) =>
  admin.put(`/admin/settings/channels/${channel}`, {
    estimatedFeePct: '10',
    maxVariations: 50,
    maxPriceRatio: '7',
    ...change,
  });
const isBreached = async () =>
  (await db.listing.findUniqueOrThrow({ where: { id: prices.shopee } })).limitBreach;
/** As a cost change that broke the listing leaves it: 1GB/4d now sells at 12.00. */
async function breach() {
  await db.providerProduct.update({
    where: { id: prices.productId('1GB/4d') },
    data: { netPriceUsd: '2.00' },
  });
  await db.listing.update({ where: { id: prices.shopee }, data: { limitBreach: true } });
  const { id } = await prices.variation('1GB/4d');
  await db.listingVariation.update({ where: { id }, data: { pushStatus: 'PENDING' } });
}

describe('setting overrides', () => {
  it('refuses a listing whose highest price is over 7 times its lowest, and names both', async () => {
    const error = await set({ '1GB/4d': '16.00' }).catch((body: unknown) => body);
    expect(error).toMatchObject({
      code: 'PRICE_RATIO',
      details: [
        {
          listingId: prices.shopee,
          channel: 'SHOPEE',
          title: CHINA,
          highest: { variation: '3GB, 12 Days', priceMyr: '113.88' },
          lowest: { variation: '1GB, 4 Days', priceMyr: '16.00' },
        },
      ],
    });
    expect([await overrides(), await events(), await db.auditLog.count()]).toEqual([[], [], 0]);
    expect(await statuses('SHOPEE')).toEqual({ SYNCED: 570 });
  });

  it('checks the changes as one set', async () => {
    await expect(set({ '1GB/4d': '16.00', '3GB/12d': '111.00' })).resolves.toEqual({ changed: 2 });
    expect(await overrides()).toEqual([
      ['SHOPEE', '16.00'],
      ['SHOPEE', '111.00'],
    ]);
    expect(await events()).toEqual([prices.shopee]);
    expect(await statuses('SHOPEE')).toEqual({ PENDING: 2, SYNCED: 568 });
  });

  it('allows exactly 7 times', async () => {
    await set({ '1GB/4d': '16.00', '3GB/12d': '112.00' });
    await expect(set({ '3GB/12d': '112.01' })).rejects.toMatchObject({ code: 'PRICE_RATIO' });
  });

  it('allows on Lazada what Shopee refuses, and keeps the prices of channels apart', async () => {
    await set({ '1GB/4d': '16.00' }, { channel: 'LAZADA' });
    expect(await statuses('SHOPEE')).toEqual({ SYNCED: 570 });
    expect(await statuses('LAZADA')).toEqual({ PENDING: 1, SYNCED: 569 });
    const price = async (channel: Channel) =>
      (await admin.get('/admin/prices', { channel, overridden: 'true' })).body.items.map(
        (item: { priceMyr: string }) => item.priceMyr,
      );
    expect([await price('LAZADA'), await price('SHOPEE')]).toEqual([['16.00'], []]);
  });

  it('lets only one of two edits pass that break the limit together', async () => {
    // Each is fine on its own: 113.88 / 16.50, and 118.00 / 17.28.
    const results = await Promise.allSettled([
      set({ '1GB/4d': '16.50' }),
      set({ '3GB/12d': '118.00' }),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'PRICE_RATIO' },
    });
    expect(await overrides()).toHaveLength(1);
  });

  it('wants a price below cost confirmed', async () => {
    // It costs USD 2.88 x 4 = MYR 11.52.
    await set({ '1GB/4d': '11.52' }, { channel: 'LAZADA' });
    const refused = await set({ '1GB/4d': '11.51' }, { channel: 'LAZADA' }).catch((e: unknown) => e);
    expect(refused).toMatchObject({
      code: 'BELOW_COST',
      details: [{ channel: 'LAZADA', priceMyr: '11.51', costMyr: '11.52' }],
    });
    await set({ '1GB/4d': '11.51' }, { channel: 'LAZADA', confirmBelowCost: true });
    // That one stays below cost, but only what changes needs confirming.
    await set({ '1GB/5d': '30.00' }, { channel: 'LAZADA' });
  });

  it('tells Operations that a price is below cost, but not the cost', async () => {
    const error = await overrider(operations, prices)({ '1GB/4d': '1.00' }, { channel: 'LAZADA' })
      .catch((body: unknown) => body);
    expect(error).toMatchObject({ code: 'BELOW_COST', details: [{ priceMyr: '1.00' }] });
    expect(JSON.stringify(error)).not.toMatch(/costMyr|costUsd|11\.52|2\.88/);
  });

  it('writes and sends nothing if nothing changes', async () => {
    await set({ '1GB/4d': '18.00' });
    await db.$executeRaw`TRUNCATE "OutboxEvent", "AuditLog"`;
    const before = await db.$queryRaw`SELECT id, xmin::text FROM "ChannelPrice"`;
    expect(await set({ '1GB/4d': '18', '1GB/5d': null })).toEqual({ changed: 0 });
    expect(await db.$queryRaw`SELECT id, xmin::text FROM "ChannelPrice"`).toEqual(before);
    expect([await events(), await db.auditLog.count()]).toEqual([[], 0]);
  });

  it('sends nothing for an override that equals the default, and saves it', async () => {
    expect(await set({ '1GB/4d': '17.28' })).toEqual({ changed: 1 });
    expect([await overrides(), await events()]).toEqual([[['SHOPEE', '17.28']], []]);
  });

  it('removes an override with null, and sends the default', async () => {
    await set({ '1GB/4d': '18.00' });
    await db.$executeRaw`TRUNCATE "OutboxEvent"`;
    await set({ '1GB/4d': null });
    expect([await overrides(), await events()]).toEqual([[], [prices.shopee]]);
  });

  it('sends nothing for the website', async () => {
    await set({ '1GB/4d': '1.00' }, { channel: 'WEBSITE', confirmBelowCost: true });
    expect(await events()).toEqual([]);
    expect(await statuses('WEBSITE')).toEqual({ SYNCED: 570 });
  });

  it('records old and new for each product', async () => {
    await set({ '1GB/4d': '18.00' });
    await set({ '1GB/4d': '19.00', '1GB/5d': '22.00' });
    const entries = await db.auditLog.findMany({ orderBy: { id: 'asc' }, skip: 1 });
    expect(entries).toHaveLength(2);
    expect(entries.find(({ entityId }) => entityId === prices.productId('1GB/4d'))).toMatchObject({
      actorId: admin.user.id,
      action: 'price.override',
      entity: 'ProviderProduct',
      before: { channel: 'SHOPEE', overrideMyr: '18.00' },
      after: { channel: 'SHOPEE', overrideMyr: '19.00' },
    });
  });

  it('saves it for a product that no listing sells, and for a draft, without a check', async () => {
    const { id } = await createProduct(db);
    const { status } = await admin.put('/admin/prices', {
      channel: 'SHOPEE',
      changes: [{ productId: id, overrideMyr: '9999.00' }],
    });
    expect(status).toBe(200);
    await db.listing.update({ where: { id: prices.shopee }, data: { status: 'DRAFT' } });
    await set({ '1GB/4d': '12.00' });
    expect(await events()).toEqual([]);
    await db.channelPrice.deleteMany({ where: { productId: id } });
    await db.providerProduct.delete({ where: { id } });
  });

  it('checks a listing that is being published, but leaves the sending to that', async () => {
    await db.listing.update({ where: { id: prices.shopee }, data: { status: 'PUBLISHING' } });
    await expect(set({ '1GB/4d': '12.00' })).rejects.toMatchObject({ code: 'PRICE_RATIO' });
    await set({ '1GB/4d': '17.00' });
    expect(await events()).toEqual([]);
    expect(await statuses('SHOPEE')).toEqual({ PENDING: 1, SYNCED: 569 });
  });

  it('uses the same number of statements for 1 change and for all', async () => {
    const save = (productIds: string[], overrideMyr: string) =>
      admin.put('/admin/prices', {
        channel: 'SHOPEE',
        changes: productIds.map((productId) => ({ productId, overrideMyr })),
      });
    const [first, ...others] = prices.productIds;
    const one = await countQueries(async () => save([first!], '80.00'));
    const many = await countQueries(async () => save(others, '80.00'));
    expect([one.result.status, many.result.body]).toEqual([200, { changed: others.length }]);
    expect(others.length).toBeGreaterThan(20);
    expect(many.count).toBe(one.count);
    const everything = await db.providerProduct.findMany({ select: { id: true } });
    const full = await countQueries(async () => save(everything.map(({ id }) => id), '400.00'));
    expect([full.result.status, full.result.body]).toEqual([200, { changed: 570 }]);
    expect(full.count).toBe(one.count);
  });

  it('lets a listing in breach be improved in steps, but not get worse', async () => {
    await breach();
    // 113.88 / 12.00 is 9.49 times.
    await expect(set({ '1GB/4d': '11.99' })).rejects.toMatchObject({ code: 'PRICE_RATIO' });
    await set({ '1GB/4d': '15.00' });
    expect([await isBreached(), await events()]).toEqual([true, []]);
    await expect(set({ '1GB/4d': '14.99' })).rejects.toMatchObject({ code: 'PRICE_RATIO' });
    await set({ '3GB/12d': '105.00' });
    expect([await isBreached(), await events()]).toEqual([false, [prices.shopee]]);
    expect(await statuses('SHOPEE')).toEqual({ PENDING: 2, SYNCED: 568 });
  });

  it.each([
    ['no changes', { changes: [] }],
    ['a product twice', { twice: true }],
    ['3 decimals', { overrideMyr: '17.281' }],
    ['a number', { overrideMyr: 17.28 }],
    ['zero', { overrideMyr: '0.00' }],
    ['a negative price', { overrideMyr: '-1.00' }],
    ['too much', { overrideMyr: '100000.00' }],
    ['no price', { overrideMyr: undefined }],
    ['an unknown channel', { channel: 'EBAY' }],
  ])('refuses %s', async (_, { twice = false, ...input }: Record<string, unknown>) => {
    const change = { productId: prices.productId('1GB/4d'), overrideMyr: '18.00', ...input };
    const { channel = 'SHOPEE', changes, ...one } = change as Record<string, unknown>;
    // The same id in other letters is the same product.
    const other = { ...one, productId: String(one.productId).toUpperCase() };
    const { status, body } = await admin.put('/admin/prices', {
      channel,
      changes: changes ?? (twice ? [one, other] : [one]),
    });
    expect([status, body.code]).toEqual([400, 'INVALID_INPUT']);
  });

  it('refuses a product that does not exist', async () => {
    const changes = [{ productId: '01a2a921-6049-7827-8015-1572f57df12b', overrideMyr: '18.00' }];
    const { status, body } = await admin.put('/admin/prices', { channel: 'SHOPEE', changes });
    expect([status, body.code]).toEqual([404, 'PRODUCT_NOT_FOUND']);
  });
});

describe('the pricing settings', () => {
  it('are shown with the limits of the channels', async () => {
    const { status, body } = await admin.get('/admin/settings');
    expect(status).toBe(200);
    expect(body.pricing).toMatchObject({
      id: prices.settingId,
      markup: '1.5',
      usdMyrRate: '4',
      createdBy: null,
    });
    expect(body.channels).toContainEqual({
      channel: 'SHOPEE',
      maxTiers: 2,
      maxVariations: 50,
      maxPriceRatio: '7',
      estimatedFeePct: '10',
    });
  });

  it('can be previewed, which writes nothing', async () => {
    const preview = (body: object) => admin.post('/admin/settings/pricing/preview', body);
    const good = await preview({ markup: '1.5', usdMyrRate: '4.1' });
    expect([good.status, good.body]).toEqual([
      200,
      {
        changed: { WEBSITE: 570, SHOPEE: 570, LAZADA: 570 },
        violations: [],
        belowCost: { isEveryDefault: false, prices: [] },
      },
    ]);
    await set({ '3GB/12d': '120.00' });
    const bad = await preview({ markup: '1.5', usdMyrRate: '3.9' });
    expect(bad.body.changed).toEqual({ WEBSITE: 570, SHOPEE: 569, LAZADA: 570 });
    expect(bad.body.violations).toMatchObject([
      {
        listingId: prices.shopee,
        violation: { code: 'PRICE_RATIO' },
        highest: { priceMyr: '120.00' },
        lowest: { priceMyr: '16.85' },
      },
    ]);
    expect(await db.pricingSetting.count()).toBe(1);
  });

  it('name in the preview what saving them would ask to confirm', async () => {
    const preview = async (body: object) =>
      (await admin.post('/admin/settings/pricing/preview', body)).body.belowCost as {
        isEveryDefault: boolean;
        prices: object[];
      };
    // USD 18.98 costs 75.92 at 4.00, and 77.82 at 4.10.
    await set({ '3GB/12d': '76.00' });
    expect(await preview({ markup: '1.5', usdMyrRate: '4' })).toEqual({
      isEveryDefault: false,
      prices: [],
    });
    const { isEveryDefault, prices: losses } = await preview({ markup: '1.5', usdMyrRate: '4.1' });
    expect([isEveryDefault, losses]).toEqual([
      false,
      [
        {
          channel: 'SHOPEE',
          productId: prices.productId('3GB/12d'),
          productCode: expect.any(String) as string,
          priceMyr: '76.00',
          costMyr: '77.82',
        },
      ],
    ]);
    await expect(setRate('4.10')).rejects.toMatchObject({ code: 'BELOW_COST', details: losses });
    // Then every default is, and only the override is named.
    expect(await preview({ markup: '0.99', usdMyrRate: '4.1' })).toEqual({
      isEveryDefault: true,
      prices: losses,
    });
  });

  it('are refused if a listing would break its limit', async () => {
    await set({ '3GB/12d': '120.00' });
    await expect(setRate('3.90')).rejects.toMatchObject({ code: 'PRICE_RATIO' });
    expect(await db.pricingSetting.count()).toBe(1);
  });

  it('change every price without an override, and queue one job per marketplace listing', async () => {
    await set({ '3GB/12d': '110.00' });
    await db.$executeRaw`TRUNCATE "OutboxEvent"`;
    const { pricing } = await setRate('4.10');
    expect(pricing).toMatchObject({ markup: '1.5', usdMyrRate: '4.1', createdBy: { id: admin.user.id } });
    expect(await statuses('LAZADA')).toEqual({ PENDING: 570 });
    expect(await statuses('WEBSITE')).toEqual({ SYNCED: 570 });
    const queued = await events();
    expect(new Set(queued).size).toBe(queued.length);
    expect(queued).toHaveLength(47);
    expect(await db.auditLog.findMany({ where: { action: 'settings.pricing' } })).toMatchObject([
      { before: { markup: '1.5', usdMyrRate: '4' }, after: { markup: '1.5', usdMyrRate: '4.1' } },
    ]);
  });

  it('are refused if they are based on old ones', async () => {
    await setRate('4.10');
    await expect(setRate('4.20')).rejects.toMatchObject({ code: 'SETTINGS_CHANGED' });
    const { body } = await admin.get('/admin/settings');
    expect(body.pricing.usdMyrRate).toBe('4.1');
  });

  it('lets only one of two changes pass that are made at once', async () => {
    const results = await Promise.allSettled([setRate('4.10'), setRate('4.20')]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await db.pricingSetting.count()).toBe(2);
  });

  it('never break a limit together with an override that is saved at once', async () => {
    // 119.00 is fine at rate 4.00 (6.89 times), and rate 3.90 without it.
    const results = await Promise.allSettled([setRate('3.90'), set({ '3GB/12d': '119.00' })]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('write nothing if they are the same', async () => {
    await setRate('4.000');
    expect([await db.pricingSetting.count(), await events()]).toEqual([1, []]);
  });

  it('want a markup under 1 confirmed, and overrides that fall under the cost', async () => {
    await set({ '1GB/4d': '11.60' }, { channel: 'LAZADA' });
    await expect(setRate('4.10')).rejects.toMatchObject({
      code: 'BELOW_COST',
      details: [{ channel: 'LAZADA', priceMyr: '11.60', costMyr: '11.81' }],
    });
    // A markup under 1 is about every default price, and names the overrides besides.
    const low = await setRate('4.10', { markup: '0.9' }).catch((body: unknown) => body);
    expect(low).toMatchObject({
      code: 'BELOW_COST',
      message: expect.stringContaining('markup under 1'),
      details: [{ channel: 'LAZADA', priceMyr: '11.60', costMyr: '11.81' }],
    });
    await expect(setRate('4', { markup: '0.9' })).rejects.toMatchObject({ details: [] });
    await setRate('4.10', { markup: '0.9', confirmBelowCost: true });
  });

  it('want a loss confirmed that a cost change has caused, once they make it bigger', async () => {
    await set({ '1GB/4d': '12.00' }, { channel: 'LAZADA' });
    await db.providerProduct.update({
      where: { id: prices.productId('1GB/4d') },
      data: { netPriceUsd: '3.10' },
    });
    await expect(setRate('4.10')).rejects.toMatchObject({
      code: 'BELOW_COST',
      details: [{ channel: 'LAZADA', priceMyr: '12.00', costMyr: '12.71' }],
    });
    // It costs 12.09 then, instead of 12.40.
    await setRate('3.90');
  });

  it('want default prices confirmed that rounding puts under the cost', async () => {
    const error = (await setRate('4.03', { markup: '1' }).catch((body: unknown) => body)) as {
      code: string;
      details: { productId: string; channel: string; priceMyr: string }[];
    };
    expect(error.code).toBe('BELOW_COST');
    // USD 2.88 x 4.03 is 11.6064, sold at 11.61.
    expect(error.details.some(({ productId }) => productId === prices.productId('1GB/4d'))).toBe(false);
    const perChannel = (name: string) =>
      error.details.filter(({ channel }) => channel === name).length;
    expect(perChannel('SHOPEE')).toBeGreaterThan(0);
    expect(perChannel('SHOPEE')).toBe(perChannel('WEBSITE'));
  });

  it('may change while a listing is in breach, if that gets no worse', async () => {
    await breach();
    await set({ '1GB/4d': '15.00', '3GB/12d': '113.88' });
    await setRate('4.10');
    expect(await isBreached()).toBe(true);
    expect(await events()).not.toContain(prices.shopee);
  });

  it('may change when only rounding makes the ratio of a listing in breach bigger', async () => {
    await breach();
    // 113.88 / 12.00 is 9.4900 times, and 116.73 / 12.30 is 9.4902.
    const preview = await admin.post('/admin/settings/pricing/preview', {
      markup: '1.5',
      usdMyrRate: '4.1',
    });
    expect(preview.body.violations).toEqual([]);
    await setRate('4.10');
    expect(await isBreached()).toBe(true);
  });

  it('are refused if an override makes the ratio of a listing in breach really bigger', async () => {
    await breach();
    await set({ '3GB/12d': '113.88' });
    await expect(setRate('3.90')).rejects.toMatchObject({ code: 'PRICE_RATIO' });
    await setRate('4.10');
  });

  it.each([
    { markup: '0' },
    { markup: '100.01' },
    { markup: '1.0000001' },
    { markup: 1.5 },
    { usdMyrRate: '0.009' },
    { usdMyrRate: '1000.1' },
    { basedOn: 'x' },
  ])('refuse %j', async (input) => {
    await expect(setRate('4.1', input)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('the settings of a channel', () => {
  it('are saved and recorded', async () => {
    const { status, body } = await setChannel('SHOPEE', { estimatedFeePct: '12.5' });
    expect(status).toBe(200);
    expect(body.channels).toContainEqual(
      expect.objectContaining({ channel: 'SHOPEE', estimatedFeePct: '12.5' }),
    );
    expect(await db.auditLog.findMany()).toMatchObject([
      {
        action: 'settings.channel',
        entityId: 'SHOPEE',
        before: { estimatedFeePct: '10' },
        after: { estimatedFeePct: '12.5', maxPriceRatio: '7' },
      },
    ]);
  });

  it('refuse a limit that a listing would break', async () => {
    const ratio = await setChannel('SHOPEE', { maxPriceRatio: '6.5' });
    expect([ratio.status, ratio.body.code]).toEqual([409, 'PRICE_RATIO']);
    const count = await setChannel('SHOPEE', { maxVariations: 2 });
    expect([count.status, count.body.code]).toEqual([409, 'TOO_MANY_VARIATIONS']);
    expect((await setChannel('LAZADA', { maxVariations: null, maxPriceRatio: null })).status).toBe(200);
  });

  it('may change while a listing is in breach, and a higher limit ends that', async () => {
    await breach();
    expect((await setChannel('SHOPEE', { estimatedFeePct: '11' })).status).toBe(200);
    expect((await setChannel('SHOPEE', { maxPriceRatio: '8' })).status).toBe(200);
    expect([await isBreached(), await events()]).toEqual([true, []]);
    expect((await setChannel('SHOPEE', { maxPriceRatio: '7.9' })).body.code).toBe('PRICE_RATIO');
    expect((await setChannel('SHOPEE', { maxPriceRatio: '10' })).status).toBe(200);
    expect([await isBreached(), await events()]).toEqual([false, [prices.shopee]]);
  });

  it.each([
    { estimatedFeePct: '100.1' },
    { estimatedFeePct: '-1' },
    { maxVariations: 0 },
    { maxPriceRatio: '0.9' },
    { maxTiers: 3 },
  ])('refuse %j', async (input) => {
    expect((await setChannel('SHOPEE', input)).status).toBe(400);
  });
});

describe('the price list', () => {
  const list = async (query: object = {}, staff = admin) => {
    const { status, body } = await staff.get('/admin/prices', { channel: 'SHOPEE', ...query });
    expect(status, JSON.stringify(body)).toBe(200);
    return body;
  };
  const codeOf = async (name: string) =>
    (await db.providerProduct.findUniqueOrThrow({ where: { id: prices.productId(name) } })).productCode;

  it('has everything about a price', async () => {
    await set({ '1GB/4d': '18.00' });
    const { items } = await list({ search: (await codeOf('1GB/4d')).toLowerCase() });
    expect(items).toEqual([
      {
        productId: prices.productId('1GB/4d'),
        productCode: await codeOf('1GB/4d'),
        name: expect.stringContaining('China'),
        destination: { id: expect.any(String), name: 'China' },
        type: 'DAILY_PACK',
        usageDays: 4,
        dataGb: 1,
        onSale: true,
        defaultMyr: '17.28',
        overrideMyr: '18.00',
        priceMyr: '18.00',
        isBelowCost: false,
        listing: { id: prices.shopee, title: CHINA, status: 'LIVE', limitBreach: false },
        push: { status: 'PENDING', lastAcceptedMyr: '17.28', error: null },
        costUsd: '2.88',
        marginMyr: '6.48',
        marginPct: '36.00',
      },
    ]);
  });

  it('shows Finance the cost, and Operations nothing of it', async () => {
    expect((await list({ limit: 1 }, finance)).items[0]).toHaveProperty('costUsd');
    const text = JSON.stringify(await list({ limit: 100 }, operations));
    // All they learn is whether a price is below cost.
    expect(text.replaceAll('"isBelowCost":false', '')).not.toMatch(/cost|margin/i);
  });

  it('shows everyone which prices are below cost, and nothing more of the cost', async () => {
    await set({ '1GB/4d': '11.00', '1GB/5d': '30.00' }, { channel: 'LAZADA', confirmBelowCost: true });
    const query = { channel: 'LAZADA', belowCost: 'true' };
    const { items } = await list(query, operations);
    expect(items).toMatchObject([
      { productId: prices.productId('1GB/4d'), priceMyr: '11.00', isBelowCost: true },
    ]);
    expect(JSON.stringify(items)).not.toMatch(/costMyr|costUsd|margin|11\.52|2\.88/);
    expect((await list({ belowCost: 'true' })).items).toEqual([]);
    const others = await list({ ...query, belowCost: 'false', search: await codeOf('1GB/4d') });
    expect(others.items).toEqual([]);
  });

  it('filters by breach', async () => {
    expect((await list({ breach: 'true' })).items).toEqual([]);
    await breach();
    const { items } = await list({ breach: 'true', limit: 100 });
    expect(items).toHaveLength(prices.productIds.length);
    expect(items[0].listing).toMatchObject({ id: prices.shopee, limitBreach: true });
    const code = await codeOf('1GB/4d');
    expect((await list({ breach: 'false', search: code })).items).toEqual([]);
  });

  it('comes in pages that hold every product once', async () => {
    const codes: string[] = [];
    const read = async (cursor?: string): Promise<void> => {
      const page = await list({ limit: 100, ...(cursor && { cursor }) });
      codes.push(...page.items.map((item: { productCode: string }) => item.productCode));
      if (page.nextCursor) await read(page.nextCursor);
    };
    await read();
    expect([codes.length, new Set(codes).size]).toEqual([570, 570]);
  });

  it('filters', async () => {
    await set({ '1GB/4d': '18.00' });
    const { destinationId } = await db.listing.findUniqueOrThrow({ where: { id: prices.shopee } });
    const count = async (query: object) => (await list({ limit: 100, ...query })).items.length;
    expect(await count({ pushStatus: 'PENDING' })).toBe(1);
    expect(await count({ pushStatus: 'FAILED' })).toBe(0);
    expect(await count({ overridden: 'true' })).toBe(1);
    expect(await count({ overridden: 'false', search: await codeOf('1GB/4d') })).toBe(0);
    expect(await count({ search: '%' })).toBe(0);
    const { items } = await list({ destination: destinationId, limit: 100 });
    expect(new Set(items.map((item: { destination: { name: string } }) => item.destination.name))).toEqual(
      new Set(['China']),
    );
    const website = await list({ channel: 'WEBSITE', limit: 1 });
    expect(website.items[0].push).toBeNull();
    expect((await list({ channel: 'WEBSITE', pushStatus: 'SYNCED' })).items).toEqual([]);
  });

  it.each([{ channel: 'EBAY' }, { channel: undefined }, { limit: 101 }, { overridden: 'x' }, { other: 1 }])(
    'refuses %j',
    async (query) => {
      const { status } = await admin.get('/admin/prices', { channel: 'SHOPEE', ...query });
      expect(status).toBe(400);
    },
  );
});

describe('who may do it', () => {
  it('follows the roles', async () => {
    const calls = (staff: Staff) => [
      staff.get('/admin/prices', { channel: 'SHOPEE' }),
      staff.put('/admin/prices', {}),
      staff.get('/admin/settings'),
      staff.post('/admin/settings/pricing/preview', {}),
      staff.put('/admin/settings/pricing', {}),
      staff.put('/admin/settings/channels/SHOPEE', {}),
    ];
    const statusesOf = async (staff: Staff) =>
      (await Promise.all(calls(staff))).map(({ status }) => status);
    expect(await statusesOf(admin)).toEqual([200, 400, 200, 400, 400, 400]);
    expect(await statusesOf(operations)).toEqual([200, 400, 403, 403, 403, 403]);
    expect(await statusesOf(finance)).toEqual([200, 403, 403, 403, 403, 403]);
  });
});

describe('locks', () => {
  it('settings and overrides wait for each other instead of deadlocking', async () => {
    const sent = vi.spyOn(db, '$transaction');
    const jobs = Array.from({ length: 4 }, (_, index) => [
      set({ '1GB/4d': `18.0${index}`, '3GB/12d': `110.0${index}` }),
      set({ '3GB/12d': `111.0${index}`, '1GB/4d': `19.0${index}` }),
      set({ '1GB/4d': `20.0${index}` }, { channel: 'LAZADA' }),
      setChannel('SHOPEE', { estimatedFeePct: String(index) }),
    ]).flat();
    const results = await Promise.allSettled([...jobs, setRate('4.05')]);
    expect(results.filter(({ status }) => status === 'rejected')).toEqual([]);
    // None had to be run again.
    expect(sent.mock.calls.length).toBe(results.length);
    sent.mockRestore();
  });

  it('many changes wait without a connection each, and too many are refused', async () => {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query(`BEGIN; SELECT pg_advisory_xact_lock(hashtext('pricing'))`);
      const jobs = Array.from({ length: 25 }, (_, index) =>
        admin.put('/admin/settings/channels/LAZADA', {
          estimatedFeePct: String(index % 5),
          maxVariations: null,
          maxPriceRatio: null,
        }),
      ).map((job) => job.then((reply) => reply));
      const refused = await Promise.race(jobs);
      expect(refused).toMatchObject({ status: 503, body: { code: 'BUSY' } });
      const others = await Promise.all(Array.from({ length: 8 }, () => admin.get('/admin/orders')));
      expect(new Set(others.map(({ status }) => status))).toEqual(new Set([200]));
      await client.query('ROLLBACK');
      const statuses = (await Promise.all(jobs)).map(({ status }) => status);
      expect(statuses.filter((status) => status === 503)).toHaveLength(3);
      expect(statuses.filter((status) => status === 200)).toHaveLength(22);
    } finally {
      await client.end();
    }
  });

  it('changes of listings wait in the same line', async () => {
    const unknown = '01a2a921-6049-7827-8015-1572f57df12b';
    const contents = {
      destination: unknown,
      productType: 'DAILY_PACK',
      title: 'Nowhere',
      tier1Name: 'Data',
      tier2Name: 'Days',
      options1: [],
      options2: [],
      variations: [],
    };
    // Each finds nothing, but only once it is its turn.
    const kinds = [
      () => admin.post('/admin/listings', { channel: 'SHOPEE', ...contents }),
      () => admin.put(`/admin/listings/${unknown}`, { version: 1, ...contents }),
      () => admin.post(`/admin/listings/${unknown}/publish`, { version: 1 }),
      () => admin.post(`/admin/listings/${unknown}/archive`, { version: 1 }),
      () =>
        admin.put('/admin/prices', {
          channel: 'SHOPEE',
          changes: [{ productId: unknown, overrideMyr: '20.00' }],
        }),
    ];
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query(`BEGIN; SELECT pg_advisory_xact_lock(hashtext('pricing'))`);
      const jobs = Array.from({ length: 25 }, (_, index) => kinds[index % kinds.length]!()).map((job) =>
        job.then((reply) => reply),
      );
      const refused = await Promise.race(jobs);
      expect(refused).toMatchObject({ status: 503, body: { code: 'BUSY' } });
      const { rows } = await client.query<{ count: number }>(
        `SELECT count(*)::int FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      expect(rows[0]!.count).toBeLessThanOrEqual(2);
      await client.query('ROLLBACK');
      const statuses = (await Promise.all(jobs)).map(({ status }) => status);
      expect(statuses.filter((status) => status === 503)).toHaveLength(3);
      expect(statuses.filter((status) => status === 404)).toHaveLength(22);
    } finally {
      await client.end();
    }
  });
});
