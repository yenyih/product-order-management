import { UnrecoverableError } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Marketplace } from '../src/channels/channel-adapter.js';
import { ChannelAdapters } from '../src/channels/channels.module.js';
import { Clock } from '../src/clock.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { RetryLater } from '../src/outbox/handlers.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { type Catalogue, type DraftBody, lister, seedCatalogue } from './helpers/listings.js';
import { type MarketplaceName, startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { signIn, type Staff } from './helpers/staff.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

const TYPE = 'listing.publish_requested';
const HOUR = 60 * 60_000;
const MARKETPLACES = ['SHOPEE', 'LAZADA'] as const;

let testApp: TestApp;
let db: PrismaService;
let catalogue: Catalogue;
let mocks: TestProviderMock;
let worker: TestWorker;
let admin: Staff;
let listings: ReturnType<typeof lister>;

beforeAll(async () => {
  testApp = await startTestApp({ MARKETPLACE_TIMEOUT_MS: '700' });
  db = testApp.db;
  catalogue = await seedCatalogue(db);
  mocks = await startTestProvider();
  worker = await startTestWorker();
  admin = await signIn(testApp.app, db);
  listings = lister(admin);
});

afterAll(async () => {
  await worker?.close();
  await mocks?.close();
  await testApp?.close();
  delete process.env.MARKETPLACE_TIMEOUT_MS;
});

beforeEach(async () => {
  await catalogue.reset();
  await db.integrationToken.deleteMany();
  await mocks.reset();
  // As the database has none of the seeded listings either.
  await mocks.marketplace('shopee', 'empty', {});
  await mocks.marketplace('lazada', 'empty', {});
});

afterEach(() => vi.restoreAllMocks());

const nameOf = (channel: Marketplace) => channel.toLowerCase() as MarketplaceName;
const grid = (over: Partial<DraftBody> = {}) => catalogue.body(['1GB', '2GB'], [4, 5], over);
const publish = (id: string, version: number, staff = admin) =>
  staff.post(`/admin/listings/${id}/publish`, { version });
/** A draft that staff have asked to publish. */
async function published(draft: DraftBody = grid()) {
  const { id } = await listings.create(draft);
  const { status, body } = await publish(id, 1);
  if (status !== 200) throw new Error(JSON.stringify(body));
  return id;
}
/** Runs one job as the queue does, for the newest event of the listing. */
async function run(id: string) {
  const event = await db.outboxEvent.findFirst({
    where: { type: TYPE, entityId: id },
    orderBy: { id: 'desc' },
  });
  await worker.handlers.handle(TYPE, id, event!.id);
}
const failure = (id: string) => run(id).catch((error: unknown) => error);
/** Moves the worker's time by this much. */
function later(ms: number) {
  vi.restoreAllMocks();
  const clock = worker.app.get(Clock);
  const now = clock.now.bind(clock);
  vi.spyOn(clock, 'now').mockImplementation(async (tx) => new Date((await now(tx)).getTime() + ms));
}
const row = (id: string) => db.listing.findUniqueOrThrow({ where: { id } });
const variationsOf = (listingId: string) =>
  db.listingVariation.findMany({ where: { listingId }, orderBy: { sku: 'asc' } });
interface Item {
  title: string;
  description: string;
  itemSku: string;
  onSale: boolean;
  skus: { sku: string; skuId: string; variation: string; price: string }[];
}
const items = async (channel: Marketplace) =>
  Object.entries((await mocks.marketplaceState(nameOf(channel))).published) as [string, Item][];
/** The price that the marketplace asks now, by our SKU. */
async function priceAt(channel: Marketplace, sku: string) {
  const { prices } = await mocks.marketplaceState(nameOf(channel));
  const found = (await items(channel)).flatMap(([, item]) => item.skus).find((each) => each.sku === sku)!;
  return Number(prices[found.skuId] ?? found.price).toFixed(2);
}
const skuOf = (name: string, prefix = 'SHP') => `${prefix}-${catalogue.product(name).productCode}`;
const override = async (name: string, overrideMyr: string | null, channel = 'SHOPEE') =>
  admin.put('/admin/prices', {
    channel,
    changes: [{ productId: catalogue.product(name).id, overrideMyr }],
  });

describe('publishing', () => {
  it.each(MARKETPLACES)('creates one item on %s and saves its ids', async (channel) => {
    const id = await published(grid({ channel, title: 'China <5G> & more' }));
    expect(await row(id)).toMatchObject({ status: 'PUBLISHING', marketplaceStatus: 'PENDING' });
    await worker.runAllJobs();
    const listing = await row(id);
    const [[itemId, item], ...others] = (await items(channel)) as [[string, Item]];
    expect(others).toEqual([]);
    expect(item).toMatchObject({ title: 'China <5G> & more', onSale: true });
    expect(item.description).toContain('Days of use: 4, 5');
    expect(listing).toMatchObject({
      status: 'LIVE',
      externalItemId: itemId,
      marketplaceStatus: 'SYNCED',
      marketplaceError: null,
      pushLeasedUntil: null,
    });
    const skuIds = new Map(item.skus.map(({ sku, skuId }) => [sku, skuId]));
    for (const each of await variationsOf(id)) {
      expect(each).toMatchObject({
        active: true,
        externalSkuId: skuIds.get(each.sku),
        pushStatus: 'SYNCED',
      });
    }
    expect((await variationsOf(id))[0]!.lastPushedPriceMyr?.toFixed(2)).toBe('17.28');
    const { body } = await admin.get(`/admin/listings/${id}`);
    expect(body.marketplace).toEqual({ status: 'SYNCED', error: null, itemId });
  });

  it('sends the options in the order that staff chose, without unused ones', async () => {
    const draft = catalogue.body(['2GB', '1GB'], [6, 4]);
    draft.variations = draft.variations.filter(
      ({ option1, option2 }) => option1 === '1GB' || option2 === '4 Days',
    );
    draft.options1.push('3GB');
    const adapter = worker.app.get(ChannelAdapters).of('SHOPEE');
    const sent = vi.spyOn(adapter, 'publishListing');
    await published(draft);
    await worker.runAllJobs();
    expect(sent.mock.calls[0]![0]).toMatchObject({
      options1: ['2GB', '1GB'],
      options2: ['6 Days', '4 Days'],
    });
    const [[, item]] = (await items('SHOPEE')) as [[string, Item]];
    expect(item.skus.find(({ sku }) => sku === skuOf('2GB/4d'))!.variation).toBe('2GB, 4 Days');
  });

  it('puts a website listing on sale at once, without a job', async () => {
    const { id } = await listings.create(grid({ channel: 'WEBSITE' }));
    const { body } = await publish(id, 1);
    expect(body).toEqual({ id, version: 2, status: 'LIVE' });
    expect(await db.outboxEvent.count()).toBe(0);
    const shop = await admin.get('/v1/listings').set('x-api-key', process.env.WEBSITE_API_KEY!);
    expect(shop.body.items).toMatchObject([{ id, variations: expect.any(Array) }]);
    expect((await admin.get(`/admin/listings/${id}`)).body.marketplace).toBeNull();
    expect((await variationsOf(id))[0]).toMatchObject({ publishedAt: expect.any(Date) });
  });

  it('twice makes one item, also if both jobs run', async () => {
    const { id } = await listings.create(grid());
    const answers = await Promise.all([publish(id, 1), publish(id, 1)]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    const { body } = await publish(id, 2);
    expect(body.code).toBe('LISTING_IS_PUBLISHING');
    const results = await Promise.allSettled([run(id), run(id)]);
    expect(results.some(({ status }) => status === 'fulfilled')).toBe(true);
    await run(id);
    expect(await items('SHOPEE')).toHaveLength(1);
  });

  it('returns every violation, and changes nothing', async () => {
    const other = await published(catalogue.body(['1GB'], [1]));
    const off = catalogue.product('2GB/4d');
    await db.providerProduct.update({ where: { id: off.id }, data: { onSale: false } });
    const { id } = await listings.create(catalogue.body(['1GB', '2GB', '3GB'], [1, 4, 30]));
    const { status, body } = await publish(id, 1);
    expect([status, body.code]).toEqual([409, 'LISTING_INVALID']);
    expect(body.details).toMatchObject([
      { code: 'PRICE_RATIO' },
      { code: 'PRODUCT_OFF_SALE', productCodes: [off.productCode] },
      { code: 'PRODUCT_TAKEN', listing: { id: other } },
    ]);
    expect(await row(id)).toMatchObject({ status: 'DRAFT', version: 1 });
    expect((await publish(id, 9)).body.code).toBe('VERSION_CHANGED');
  });

  it('refuses a product that is live on the channel, and allows it on another', async () => {
    await published(grid());
    const again = await listings.create(grid());
    expect((await publish(again.id, 1)).body.details).toMatchObject([{ code: 'PRODUCT_TAKEN' }]);
    await published(grid({ channel: 'LAZADA' }));
    await published(grid({ channel: 'WEBSITE' }));
  });

  it('lets one of two drafts with the same product through', async () => {
    const drafts = await Promise.all([1, 2, 3].map(() => listings.create(grid())));
    const answers = await Promise.all(drafts.map(({ id }) => publish(id, 1)));
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
    const refused = answers.filter(({ status }) => status === 409);
    expect(refused.every(({ body }) => body.details[0].code === 'PRODUCT_TAKEN')).toBe(true);
  });

  it('cannot be edited meanwhile', async () => {
    const id = await published();
    const { status, body } = await listings.put(id, 2, grid({ title: 'New' }));
    expect([status, body.code]).toEqual([409, 'LISTING_IS_PUBLISHING']);
  });

  it('uses the same number of statements for 1 variation and for 50', async () => {
    const count = async (draft: DraftBody) => {
      const { id } = await listings.create(draft);
      const asked = await countQueries(() => publish(id, 1));
      expect(asked.result.status).toBe(200);
      const done = await countQueries(() => run(id));
      expect((await row(id)).status).toBe('LIVE');
      return [asked.count, done.count];
    };
    // Takes a token.
    await count(catalogue.body(['1GB'], [30]));
    const one = await count(catalogue.body(['2GB'], [30]));
    const many = catalogue.body(['1GB', '3GB'], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20]);
    await db.channelConfig.update({ where: { channel: 'SHOPEE' }, data: { maxPriceRatio: null } });
    many.variations.push(...catalogue.body(['2GB'], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20]).variations);
    many.options1.push('2GB');
    expect(many.variations).toHaveLength(39);
    expect(await count(many)).toEqual(one);
  });

  it('is recorded, and needs listings.edit', async () => {
    const id = await published();
    expect(await db.auditLog.findMany({ where: { action: 'listing.publish' } })).toMatchObject([
      { actorId: admin.user.id, entityId: id, after: { status: 'PUBLISHING' } },
    ]);
    const finance = await signIn(testApp.app, db, 'FINANCE');
    expect((await publish(id, 2, finance)).status).toBe(403);
    const operations = await signIn(testApp.app, db, 'OPERATIONS');
    expect((await publish(id, 1, operations)).status).toBe(409);
  });
});

describe('prices while a listing is published', () => {
  /** Does something after the marketplace has created the item, and before we save that. */
  function afterCreating(work: () => Promise<unknown>, channel: Marketplace = 'SHOPEE') {
    const adapter = worker.app.get(ChannelAdapters).of(channel);
    const create = adapter.publishListing.bind(adapter);
    vi.spyOn(adapter, 'publishListing').mockImplementationOnce(async (...args) => {
      const made = await create(...args);
      await work();
      return made;
    });
  }

  it('that change are sent afterwards', async () => {
    const id = await published();
    afterCreating(() => override('1GB/4d', '18.00'));
    await run(id);
    const [changed] = (await variationsOf(id)).filter(({ sku }) => sku === skuOf('1GB/4d'));
    expect(changed).toMatchObject({ pushStatus: 'PENDING' });
    expect(changed!.lastPushedPriceMyr?.toFixed(2)).toBe('17.28');
    expect(await priceAt('SHOPEE', skuOf('1GB/4d'))).toBe('17.28');
    await worker.runAllJobs();
    expect(await priceAt('SHOPEE', skuOf('1GB/4d'))).toBe('18.00');
    expect(await db.listingVariation.count({ where: { pushStatus: 'PENDING' } })).toBe(0);
  });

  it.each(MARKETPLACES)('are sent again if %s made the item with older ones', async (channel) => {
    const id = await published(grid({ channel }));
    const prefix = channel === 'SHOPEE' ? 'SHP' : 'LZD';
    afterCreating(async () => {
      throw new Error('crash');
    }, channel);
    await expect(run(id)).rejects.toThrow('crash');
    expect(await items(channel)).toHaveLength(1);
    await override('1GB/4d', '18.00', channel);
    later(61_000);
    await worker.runAllJobs();
    expect(await items(channel)).toHaveLength(1);
    expect(await row(id)).toMatchObject({ status: 'LIVE' });
    expect(await priceAt(channel, skuOf('1GB/4d', prefix))).toBe('18.00');
    const [variation] = await variationsOf(id);
    expect(variation).toMatchObject({ pushStatus: 'SYNCED', externalSkuId: expect.any(String) });
  });

  // 113.88 / 16.27 is 7 times exactly.
  const wide = () => catalogue.body(['1GB', '3GB'], [4, 12]);

  it('and an override that together break the limit: one of them fails', async () => {
    const { id } = await listings.create(wide());
    const [listing, price] = await Promise.all([publish(id, 1), override('1GB/4d', '16.00')]);
    expect([listing.status, price.status].sort()).toEqual([200, 409]);
    const refused = listing.status === 409 ? listing.body.details[0] : price.body;
    expect(refused.code).toBe('PRICE_RATIO');
  });

  it('and settings that together break the limit: one of them fails', async () => {
    await db.channelConfig.update({ where: { channel: 'SHOPEE' }, data: { maxPriceRatio: '6.6' } });
    const { id } = await listings.create(wide());
    const settings = { estimatedFeePct: '10', maxVariations: 50, maxPriceRatio: '6' };
    const [listing, saved] = await Promise.all([
      publish(id, 1),
      admin.put('/admin/settings/channels/SHOPEE', settings),
    ]);
    expect([listing.status, saved.status].sort()).toEqual([200, 409]);
  });

  it('that break the limit since a new cost send it back to its draft', async () => {
    const id = await published(wide());
    await db.listing.update({ where: { id }, data: { limitBreach: true } });
    await run(id);
    expect(await items('SHOPEE')).toEqual([]);
    expect(await row(id)).toMatchObject({
      status: 'DRAFT',
      limitBreach: false,
      marketplaceStatus: 'FAILED',
      marketplaceError: expect.stringContaining('limit'),
    });
  });
});

describe('a marketplace that gives no answer', () => {
  it.each(MARKETPLACES)('%s, after it has created the item: that one is used', async (channel) => {
    const id = await published(grid({ channel }));
    // The lookup, and then what creates it.
    await mocks.scenario(`${nameOf(channel)}.products`, 'success');
    await mocks.scenario(`${nameOf(channel)}.products`, 'timeout_after_accept');
    const error = await failure(id);
    expect(error).toBeInstanceOf(RetryLater);
    expect((error as RetryLater).delayMs).toBeGreaterThanOrEqual(60_000);
    expect(await row(id)).toMatchObject({
      status: 'PUBLISHING',
      marketplaceStatus: 'PENDING',
      marketplaceError: expect.any(String),
    });
    // Nothing more is sent for a while.
    expect(await failure(id)).toBeInstanceOf(RetryLater);
    later(61_000);
    await worker.runAllJobs();
    expect(await items(channel)).toHaveLength(1);
    expect(await row(id)).toMatchObject({ status: 'LIVE', marketplaceError: null });
  });

  it('completes a Shopee item without variations, which is not on sale until then', async () => {
    const id = await published();
    await mocks.scenario('shopee.products', 'success', 2);
    await mocks.scenario('shopee.products', 'fail');
    expect(await failure(id)).toBeInstanceOf(RetryLater);
    const [[itemId, half]] = (await items('SHOPEE')) as [[string, Item]];
    expect(half).toMatchObject({ skus: [], onSale: false, itemSku: id });
    expect((await row(id)).externalItemId).toBe(itemId);
    // Also if we don't know its id.
    await db.listing.update({ where: { id }, data: { externalItemId: null } });
    later(61_000);
    await worker.runAllJobs();
    const [[sameId, item], ...others] = (await items('SHOPEE')) as [[string, Item]];
    expect([sameId, others]).toEqual([itemId, []]);
    expect(item).toMatchObject({ onSale: true });
    expect(item.skus).toHaveLength(4);
    expect(await row(id)).toMatchObject({ status: 'LIVE', externalItemId: itemId });
    expect(await db.listingVariation.count({ where: { pushStatus: 'PENDING' } })).toBe(0);
  });

  it('puts a complete Shopee item on sale if only that has failed', async () => {
    const id = await published();
    await mocks.scenario('shopee.products', 'success', 3);
    await mocks.scenario('shopee.products', 'refused');
    // The item is there, so this doesn't make it a draft.
    expect(await failure(id)).toBeInstanceOf(RetryLater);
    expect((await row(id)).status).toBe('PUBLISHING');
    later(61_000);
    await worker.runAllJobs();
    const all = await items('SHOPEE');
    expect(all).toHaveLength(1);
    expect(all[0]![1].onSale).toBe(true);
  });

  it.each(MARKETPLACES)('%s, for one of the SKUs: the listing is not live yet', async (channel) => {
    const id = await published(grid({ channel }));
    await mocks.scenario(`${nameOf(channel)}.products`, 'success', channel === 'SHOPEE' ? 2 : 1);
    await mocks.scenario(`${nameOf(channel)}.products`, 'missing_sku');
    expect(await failure(id)).toBeInstanceOf(RetryLater);
    expect((await row(id)).status).toBe('PUBLISHING');
    later(61_000);
    await worker.runAllJobs();
    expect(await items(channel)).toHaveLength(1);
    expect((await row(id)).status).toBe('LIVE');
  });

  it('is given up after 24 hours, and staff can publish again', async () => {
    const id = await published();
    await mocks.scenario('shopee.products', 'fail', 3);
    expect(await failure(id)).toBeInstanceOf(RetryLater);
    later(23 * HOUR);
    expect(await failure(id)).toBeInstanceOf(RetryLater);
    later(25 * HOUR);
    expect(await failure(id)).toBeInstanceOf(UnrecoverableError);
    // The item may exist, so its products stay taken.
    expect(await row(id)).toMatchObject({
      status: 'PUBLISHING',
      marketplaceStatus: 'FAILED',
      marketplaceError: expect.stringContaining('24 hours'),
    });
    expect((await variationsOf(id)).every(({ active }) => active)).toBe(true);
    const { actions, version } = await listings.detail(id);
    expect(actions).toContain('PUBLISH');
    expect((await publish(id, version)).body).toMatchObject({ status: 'PUBLISHING' });
    later(26 * HOUR);
    await worker.runAllJobs();
    expect((await row(id)).status).toBe('LIVE');
  });

  it.each(MARKETPLACES)('%s, and a lookup that knows no item yet: nothing is sent again', async (channel) => {
    const id = await published(grid({ channel }));
    await mocks.scenario(`${nameOf(channel)}.products`, 'success');
    await mocks.scenario(`${nameOf(channel)}.products`, 'timeout_after_accept');
    expect(await failure(id)).toBeInstanceOf(RetryLater);
    const adapter = worker.app.get(ChannelAdapters).of(channel);
    const at = async (ms: number, known: boolean) => {
      later(ms);
      const create = vi.spyOn(adapter, 'publishListing');
      if (!known) vi.spyOn(adapter, 'findListing').mockResolvedValueOnce(null);
      const error = await failure(id);
      return [error instanceof RetryLater, create.mock.calls.length];
    };
    expect(await at(61_000, false)).toEqual([true, 0]);
    expect(await at(5 * 60_000, false)).toEqual([true, 0]);
    // Found after all.
    expect(await at(7 * 60_000, true)).toEqual([false, 1]);
    expect((await row(id)).status).toBe('LIVE');
    expect(await items(channel)).toHaveLength(1);
  });

  it('is asked again to create it after ten minutes without a trace of it', async () => {
    const id = await published();
    await mocks.scenario('shopee.products', 'success');
    await mocks.scenario('shopee.products', 'fail');
    expect(await failure(id)).toBeInstanceOf(RetryLater);
    later(11 * 60_000);
    await worker.runAllJobs();
    expect((await row(id)).status).toBe('LIVE');
    expect(await items('SHOPEE')).toHaveLength(1);
  });

  it('keeps the listing for a job that has taken over', async () => {
    const id = await published();
    const until = new Date(Date.now() + HOUR);
    const adapter = worker.app.get(ChannelAdapters).of('SHOPEE');
    const create = adapter.publishListing.bind(adapter);
    vi.spyOn(adapter, 'publishListing').mockImplementationOnce(async (...args) => {
      const made = await create(...args);
      await db.listing.update({ where: { id }, data: { pushLeasedUntil: until } });
      return made;
    });
    await run(id);
    expect(await row(id)).toMatchObject({ status: 'PUBLISHING', pushLeasedUntil: until });
  });
});

describe('a refused listing', () => {
  it.each([
    ['SHOPEE', 'Invalid category'],
    ['LAZADA', 'mandatory'],
  ] as const)('goes back to its draft with the reason, on %s', async (channel, reason) => {
    const id = await published(grid({ channel }));
    await mocks.scenario(`${nameOf(channel)}.products`, 'success');
    await mocks.scenario(`${nameOf(channel)}.products`, 'refused');
    await worker.runAllJobs();
    expect(await row(id)).toMatchObject({ status: 'DRAFT', marketplaceStatus: 'FAILED' });
    expect((await variationsOf(id)).some(({ active }) => active)).toBe(false);
    const { marketplace, actions } = await listings.detail(id);
    expect(marketplace.error).toContain(reason);
    expect(actions).toEqual(['EDIT', 'PUBLISH', 'ARCHIVE']);
    expect(await db.auditLog.findMany({ where: { action: 'listing.refused' } })).toMatchObject([
      { actorId: null, entityId: id, after: { reason: expect.stringContaining(reason) } },
    ]);
    // Its products are free.
    await published(grid({ channel }));
  });

  it('completes its Shopee item with what staff have changed since', async () => {
    const id = await published();
    await mocks.scenario('shopee.products', 'success', 2);
    await mocks.scenario('shopee.products', 'refused');
    await worker.runAllJobs();
    expect((await row(id)).status).toBe('DRAFT');
    expect((await listings.put(id, 2, catalogue.body(['3GB'], [4], { title: 'Better' }))).status).toBe(200);
    expect((await publish(id, 3)).status).toBe(200);
    await worker.runAllJobs();
    const all = await items('SHOPEE');
    expect(all).toHaveLength(1);
    expect(all[0]![1]).toMatchObject({ title: 'Better', onSale: true });
    expect(all[0]![1].skus.map(({ sku }) => sku)).toEqual([skuOf('3GB/4d')]);
  });

  it('is not taken for refused if its SKUs are there after all', async () => {
    const id = await published(grid({ channel: 'LAZADA' }));
    const adapter = worker.app.get(ChannelAdapters).of('LAZADA');
    await mocks.scenario('lazada.products', 'success');
    await mocks.scenario('lazada.products', 'timeout_after_accept');
    expect(await failure(id)).toBeInstanceOf(RetryLater);
    later(11 * 60_000);
    // The lookup still doesn't know it, so it is sent again, which Lazada refuses.
    vi.spyOn(adapter, 'findListing').mockResolvedValueOnce(null);
    expect(await failure(id)).toBeInstanceOf(RetryLater);
    expect((await row(id)).status).toBe('PUBLISHING');
    later(13 * 60_000);
    await worker.runAllJobs();
    expect((await row(id)).status).toBe('LIVE');
    expect(await items('LAZADA')).toHaveLength(1);
  });
});

describe('the sweep of listings', () => {
  const sweep = async () => (await worker.app.get(Sweeper).runOnce()).listings;

  it('brings back one whose job was lost, unless it has a recent event', async () => {
    const id = await published();
    await db.outboxEvent.updateMany({ data: { publishedAt: new Date() } });
    expect(await sweep()).toBe(0);
    await db.outboxEvent.updateMany({ data: { createdAt: new Date(Date.now() - 11 * 60_000) } });
    expect(await sweep()).toBe(1);
    await worker.runAllJobs();
    expect((await row(id)).status).toBe('LIVE');
    await db.$executeRaw`TRUNCATE "OutboxEvent"`;
    expect(await sweep()).toBe(0);
  });

  it('leaves out drafts and what was given up', async () => {
    const id = await published();
    await db.$executeRaw`TRUNCATE "OutboxEvent"`;
    await db.listing.update({ where: { id }, data: { marketplaceStatus: 'FAILED' } });
    expect(await sweep()).toBe(0);
  });
});
