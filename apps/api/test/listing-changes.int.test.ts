import { UnrecoverableError } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Marketplace } from '../src/channels/channel-adapter.js';
import { ChannelAdapters } from '../src/channels/channels.module.js';
import { MarketplaceFetches } from '../src/channels/marketplace-fetches.js';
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
const skuOf = (name: string, prefix = 'SHP') => `${prefix}-${catalogue.product(name).productCode}`;
const archive = (id: string, version: number, staff = admin) =>
  staff.post(`/admin/listings/${id}/archive`, { version });
const sync = (id: string, staff = admin) => staff.post(`/admin/listings/${id}/sync`);
/** A listing that is on sale. */
async function live(draft: DraftBody = grid()) {
  const id = await published(draft);
  await worker.runAllJobs();
  expect((await row(id)).status).toBe('LIVE');
  await db.outboxEvent.deleteMany();
  return id;
}
const versionOf = async (id: string) => (await row(id)).version;
const itemOf = async (id: string) => {
  const { channel, externalItemId } = await row(id);
  return (await items(channel as Marketplace)).find(([itemId]) => itemId === externalItemId)?.[1];
};
/** Does something while the marketplace is being called: before it answers. */
function during(channel: Marketplace, method: 'changeTitle' | 'takeOffSale' | 'publishListing', work: () => Promise<unknown>) {
  const adapter = worker.app.get(ChannelAdapters).of(channel);
  const send = (adapter[method] as (...args: unknown[]) => Promise<unknown>).bind(adapter);
  vi.spyOn(adapter, method).mockImplementationOnce((async (...args: unknown[]) => {
    await work();
    return send(...args);
  }) as never);
}
const LOOK_AGAIN = 11 * 60_000;

describe('the title of a live listing', () => {
  const rename = async (id: string, title: string, channel: Marketplace = 'SHOPEE') =>
    listings.put(id, await versionOf(id), grid({ title, channel }));

  it.each(MARKETPLACES)('is changed on %s too', async (channel) => {
    const id = await live(grid({ channel }));
    expect((await rename(id, 'New & better', channel)).status).toBe(200);
    expect(await row(id)).toMatchObject({ marketplaceStatus: 'PENDING', status: 'LIVE' });
    await worker.runAllJobs();
    expect(await itemOf(id)).toMatchObject({ title: 'New & better', onSale: true });
    expect(await row(id)).toMatchObject({ marketplaceStatus: 'SYNCED', pushLeasedUntil: null });
  });

  it('is all that can be changed there', async () => {
    const id = await live();
    const refused = async (draft: DraftBody) => {
      const { status, body } = await listings.put(id, 2, draft);
      expect([status, body.code]).toEqual([409, 'LISTING_IS_LIVE']);
      expect(body.message).toContain('archive');
    };
    await refused(catalogue.body(['1GB'], [4, 5]));
    await refused(grid({ options1: ['2GB', '1GB'] }));
    await refused(grid({ tier1Name: 'Size' }));
    await refused(grid({ destination: 'SG' }));
    expect(await db.outboxEvent.count()).toBe(0);
    // Nothing to send.
    expect((await listings.put(id, 2, grid())).status).toBe(200);
    expect(await db.outboxEvent.count()).toBe(0);
    expect((await listings.detail(id)).actions).toEqual(['EDIT_TITLE', 'ARCHIVE']);
  });

  it('ends as the last of two edits, also if one comes while the other is sent', async () => {
    const id = await live();
    await rename(id, 'First');
    during('SHOPEE', 'changeTitle', () => rename(id, 'Second'));
    await run(id);
    expect((await row(id)).marketplaceStatus).toBe('PENDING');
    await worker.runAllJobs();
    expect((await itemOf(id))!.title).toBe('Second');
    expect((await row(id)).marketplaceStatus).toBe('SYNCED');
  });

  it('that is refused is shown, and can be sent again', async () => {
    const id = await live();
    await rename(id, 'Refused');
    await mocks.scenario('shopee.products', 'refused');
    await worker.runAllJobs();
    const { marketplace, actions, status } = await listings.detail(id);
    expect(marketplace).toMatchObject({ status: 'FAILED', error: expect.stringContaining('category') });
    expect([status, actions]).toEqual(['LIVE', ['EDIT_TITLE', 'ARCHIVE', 'SYNC']]);
    expect(await db.auditLog.count({ where: { action: 'listing.refused', actorId: null } })).toBe(1);
    expect((await sync(id)).status).toBe(200);
    await worker.runAllJobs();
    expect((await itemOf(id))!.title).toBe('Refused');
    expect(await db.auditLog.findMany({ where: { action: 'listing.sync' } })).toMatchObject([
      { actorId: admin.user.id, entityId: id },
    ]);
    expect((await sync(id)).body.code).toBe('NOTHING_FAILED');
  });

  it('is sent again after an outage', async () => {
    const id = await live();
    await rename(id, 'Later');
    await mocks.scenario('shopee.products', 'fail');
    expect(await failure(id)).toBeInstanceOf(RetryLater);
    expect((await row(id)).marketplaceStatus).toBe('PENDING');
    later(61_000);
    await worker.runAllJobs();
    expect((await itemOf(id))!.title).toBe('Later');
  });
});

describe('editing a live website listing', () => {
  const website = (data = ['1GB', '2GB'], days = [4, 5], over: Partial<DraftBody> = {}) =>
    catalogue.body(data, days, { channel: 'WEBSITE', ...over });
  const shop = async () =>
    (await admin.get('/v1/listings').set('x-api-key', process.env.WEBSITE_API_KEY!)).body.items;

  it('changes its title, options and variations at once', async () => {
    const id = await live(website());
    const { status } = await listings.put(id, 2, website(['3GB', '1GB'], [5, 6], { title: 'New' }));
    expect(status).toBe(200);
    const [item] = await shop();
    expect(item).toMatchObject({ title: 'New', options1: ['3GB', '1GB'], options2: ['5 Days', '6 Days'] });
    expect(item.variations).toHaveLength(4);
    const removed = (await variationsOf(id)).filter(({ removedAt }) => removedAt !== null);
    expect(removed).toHaveLength(3);
    expect(removed.some(({ active }) => active)).toBe(false);
    expect(await db.outboxEvent.count()).toBe(0);
    expect((await listings.detail(id)).actions).toEqual(['EDIT', 'ARCHIVE']);
  });

  it('is checked as when it is published', async () => {
    const id = await live(website());
    await live(website(['3GB'], [4]));
    const codes = async (draft: DraftBody) => {
      const { status, body } = await listings.put(id, 2, draft);
      expect([status, body.code]).toEqual([409, 'LISTING_INVALID']);
      return body.details.map(({ code }: { code: string }) => code);
    };
    expect(await codes(website([], []))).toEqual(['EMPTY']);
    expect(await codes(website(['3GB'], [4, 5]))).toEqual(['PRODUCT_TAKEN']);
    const { body } = await listings.put(id, 2, website(['1GB'], [4], { destination: 'SG' }));
    expect(body.code).toBe('LISTING_IS_LIVE');
    expect(await versionOf(id)).toBe(2);
  });

  it('keeps a product that went off sale, hidden from shoppers', async () => {
    const id = await live(website());
    const retire = (name: string) =>
      db.providerProduct.update({
        where: { id: catalogue.product(name).id },
        data: { onSale: false },
      });
    await retire('1GB/4d');
    await retire('3GB/4d');
    const validate = async (draft: DraftBody, listingId?: string) => {
      const { body } = await admin.post('/admin/listings/validate', { ...draft, listingId });
      return body.violations.map(({ code }: { code: string }) => code);
    };
    // Something else changes: the title, the order, and a product that is on sale is added.
    const next = website(['2GB', '1GB'], [4, 5, 6], { title: 'New' });
    expect(await validate(next, id)).toEqual([]);
    expect((await listings.put(id, 2, next)).status).toBe(200);
    const [item] = await shop();
    expect(item.title).toBe('New');
    expect(item.variations).toHaveLength(5);
    const sku = skuOf('1GB/4d', 'WEB');
    expect(item.variations.map((each: { sku: string }) => each.sku)).not.toContain(sku);
    const kept = await db.listingVariation.findUniqueOrThrow({ where: { sku } });
    expect(kept).toMatchObject({ active: true, removedAt: null });

    // One that is added has to be on sale, also if the listing had it before.
    const added = website(['2GB', '1GB', '3GB'], [4, 5, 6]);
    expect(await validate(added, id)).toEqual(['PRODUCT_OFF_SALE']);
    const { body } = await listings.put(id, 3, added);
    expect(body.details).toMatchObject([
      { code: 'PRODUCT_OFF_SALE', productCodes: [catalogue.product('3GB/4d').productCode] },
    ]);
    expect((await listings.put(id, 3, website(['2GB'], [4, 5, 6]))).status).toBe(200);
    expect(await validate(next, id)).toEqual(['PRODUCT_OFF_SALE']);
    expect((await listings.put(id, 4, next)).body.code).toBe('LISTING_INVALID');
    // A draft gets no such exception.
    const draft = await listings.create(website(['1GB'], [4]));
    expect(await validate(website(['1GB'], [4]), draft.id)).toEqual(['PRODUCT_OFF_SALE']);
  });

  it('takes a sold variation away and back with its SKU, and serves its orders', async () => {
    const id = await live(website());
    const sku = skuOf('1GB/4d', 'WEB');
    const order = (orderId: string) =>
      admin.post('/v1/orders', {
        orderId,
        buyerEmail: 'buyer@example.com',
        paidAt: new Date().toISOString(),
        items: [{ lineId: '1', sku, quantity: 1, unitPriceMyr: '17.28' }],
      }).set('x-api-key', process.env.WEBSITE_API_KEY!);
    const variation = () => db.listingVariation.findUniqueOrThrow({ where: { sku } });
    const { id: variationId } = await variation();
    expect((await order('A-1')).status).toBe(201);
    expect((await listings.put(id, 2, website(['2GB'], [4, 5]))).status).toBe(200);
    expect(await variation()).toMatchObject({ id: variationId, active: false });
    // Paid just before.
    expect((await order('A-2')).status).toBe(201);
    expect((await listings.put(id, 3, website())).status).toBe(200);
    expect(await variation()).toMatchObject({ id: variationId, active: true, removedAt: null });
    const ordered = await db.orderItem.findMany();
    const { id: productId } = catalogue.product('1GB/4d');
    expect(ordered).toHaveLength(2);
    for (const each of ordered) expect(each).toMatchObject({ variationId, productId });
  });

  it('uses the same number of statements for 1 variation and for 50', async () => {
    const count = async (next: DraftBody) => {
      const id = await live(website(['1GB'], [1]));
      const { count: statements, result } = await countQueries(() => listings.put(id, 2, next));
      expect(result.status).toBe(200);
      expect((await archive(id, 3)).status).toBe(200);
      return statements;
    };
    const one = await count(website(['2GB'], [1]));
    const days = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20];
    const many = website(['1GB', '2GB', '3GB', 'Unlimited'], days);
    many.variations.length = 50;
    expect(await count(many)).toBe(one);
  });

  it('and an edit of another at the same moment never share a product', async () => {
    const [a, b] = [await live(website(['1GB'], [4])), await live(website(['2GB'], [4]))];
    const answers = await Promise.all([
      listings.put(a, 2, website(['1GB', '3GB'], [4])),
      listings.put(b, 2, website(['2GB', '3GB'], [4])),
    ]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
  });
});

describe('archiving', () => {
  it.each(MARKETPLACES)('frees the products at once, then takes the item off %s', async (channel) => {
    const id = await live(grid({ channel }));
    const { status, body } = await archive(id, 2);
    expect([status, body]).toEqual([200, { id, version: 3 }]);
    expect(await row(id)).toMatchObject({ status: 'ARCHIVED', marketplaceStatus: 'PENDING' });
    expect((await variationsOf(id)).some(({ active }) => active)).toBe(false);
    // Still shown with what it had.
    expect(await listings.detail(id)).toMatchObject({ variationCount: 4, actions: [] });
    await published(grid({ channel }));
    await run(id);
    expect((await itemOf(id))!.onSale).toBe(false);
    expect(await row(id)).toMatchObject({ marketplaceStatus: 'SYNCED', marketplaceError: null });
    expect(await db.auditLog.findMany({ where: { action: 'listing.archive' } })).toMatchObject([
      { actorId: admin.user.id, entityId: id, before: { status: 'LIVE' } },
    ]);
  });

  it('needs no job for the website, or for a draft that was never sent', async () => {
    const website = await live(grid({ channel: 'WEBSITE' }));
    expect((await archive(website, 2)).status).toBe(200);
    const { id } = await listings.create(grid());
    expect((await archive(id, 1)).status).toBe(200);
    expect(await db.outboxEvent.count()).toBe(0);
    expect((await row(id)).marketplaceStatus).toBeNull();
    const shop = await admin.get('/v1/listings').set('x-api-key', process.env.WEBSITE_API_KEY!);
    expect(shop.body.items).toEqual([]);
  });

  it('is final', async () => {
    const { id } = await listings.create(grid());
    await archive(id, 1);
    const answers = await Promise.all([
      archive(id, 2),
      listings.put(id, 2, grid()),
      admin.post(`/admin/listings/${id}/publish`, { version: 2 }),
    ]);
    for (const { status, body } of answers) {
      expect([status, body.code]).toEqual([409, 'LISTING_ARCHIVED']);
    }
    expect((await sync(id)).body.code).toBe('NOTHING_FAILED');
  });

  it('is refused while the marketplace is being asked to create the item', async () => {
    const id = await published();
    let answer;
    during('SHOPEE', 'publishListing', async () => {
      answer = (await archive(id, 2)).body.code;
    });
    await run(id);
    expect(answer).toBe('MARKETPLACE_BUSY');
    expect((await row(id)).status).toBe('LIVE');
    expect((await archive(id, 1)).body.code).toBe('VERSION_CHANGED');
  });

  it.each(MARKETPLACES)('finds an item on %s that we were never told about', async (channel) => {
    const id = await published(grid({ channel }));
    const name = nameOf(channel);
    if (channel === 'SHOPEE') {
      const adapter = worker.app.get(ChannelAdapters).of(channel);
      const send = adapter.publishListing.bind(adapter);
      vi.spyOn(adapter, 'publishListing').mockImplementationOnce(async (...args) => {
        await send(...args);
        throw new Error('crash');
      });
      await expect(run(id)).rejects.toThrow('crash');
    } else {
      await mocks.scenario(`${name}.products`, 'success');
      await mocks.scenario(`${name}.products`, 'timeout_after_accept');
      expect(await failure(id)).toBeInstanceOf(RetryLater);
    }
    expect((await items(channel))[0]![1].onSale).toBe(true);
    expect((await archive(id, 2)).body.code).toBe('MARKETPLACE_BUSY');
    await db.listing.update({
      where: { id },
      data: { pushLeasedUntil: null, externalItemId: null },
    });
    expect((await archive(id, 2)).status).toBe(200);
    await worker.runAllJobs();
    const [[itemId, item]] = (await items(channel)) as [[string, Item]];
    expect(item.onSale).toBe(false);
    expect(await row(id)).toMatchObject({ externalItemId: itemId, marketplaceStatus: 'SYNCED' });
  });

  it('looks twice before it believes that there is no item', async () => {
    const id = await published();
    expect((await archive(id, 2)).status).toBe(200);
    const error = await failure(id);
    expect(error).toBeInstanceOf(RetryLater);
    expect(await row(id)).toMatchObject({ marketplaceStatus: 'PENDING', pushLeasedUntil: null });
    later(LOOK_AGAIN);
    await worker.runAllJobs();
    expect((await row(id)).marketplaceStatus).toBe('SYNCED');
    expect(await items('SHOPEE')).toEqual([]);
  });

  it('is done if the item is off sale already', async () => {
    const id = await live(grid({ channel: 'LAZADA' }));
    const adapter = worker.app.get(ChannelAdapters).of('LAZADA');
    const { externalItemId } = await row(id);
    await adapter.takeOffSale(externalItemId!);
    // Lazada answers with an error then, which isn't one.
    await adapter.takeOffSale(externalItemId!);
    await archive(id, 2);
    await worker.runAllJobs();
    expect((await row(id)).marketplaceStatus).toBe('SYNCED');
  });

  it('covers a refused draft whose Shopee item was half made', async () => {
    const id = await published();
    await mocks.scenario('shopee.products', 'success', 2);
    await mocks.scenario('shopee.products', 'refused');
    await run(id);
    expect((await archive(id, 2)).status).toBe(200);
    await run(id);
    expect(await row(id)).toMatchObject({ status: 'ARCHIVED', marketplaceStatus: 'SYNCED' });
    expect((await itemOf(id))!.onSale).toBe(false);
  });

  it('that fails for 24 hours is shown, and staff can start it again', async () => {
    const id = await live();
    await archive(id, 2);
    // For the lookup, and then for the call itself.
    await mocks.scenario('shopee.products', 'fail');
    expect(await failure(id)).toBeInstanceOf(RetryLater);
    later(25 * HOUR);
    await mocks.scenario('shopee.products', 'success', 2);
    await mocks.scenario('shopee.products', 'refused');
    expect(await failure(id)).toBeInstanceOf(UnrecoverableError);
    expect((await itemOf(id))!.onSale).toBe(true);
    const { marketplace, actions } = await listings.detail(id);
    expect(marketplace).toMatchObject({ status: 'FAILED', error: expect.stringContaining('24 hours') });
    expect(actions).toEqual(['SYNC']);
    expect(await db.auditLog.count({ where: { action: 'listing.given_up' } })).toBe(1);
    expect((await sync(id)).status).toBe(200);
    later(26 * HOUR);
    await worker.runAllJobs();
    expect((await itemOf(id))!.onSale).toBe(false);
  });

  it('while a title is being sent takes the item off sale after it', async () => {
    const id = await live();
    await listings.put(id, 2, grid({ title: 'New' }));
    during('SHOPEE', 'changeTitle', () => archive(id, 3));
    await run(id);
    expect((await row(id)).marketplaceStatus).toBe('PENDING');
    await worker.runAllJobs();
    expect(await itemOf(id)).toMatchObject({ onSale: false });
    expect(await row(id)).toMatchObject({ status: 'ARCHIVED', marketplaceStatus: 'SYNCED' });
  });

  it('is brought back by the sweep if its job was lost', async () => {
    const id = await live();
    await archive(id, 2);
    await db.$executeRaw`TRUNCATE "OutboxEvent"`;
    expect((await worker.app.get(Sweeper).runOnce()).listings).toBe(1);
    await worker.runAllJobs();
    expect((await itemOf(id))!.onSale).toBe(false);
  });

  it('lets a product move to a new listing, and still serves orders for the old SKU', async () => {
    const id = await live();
    await archive(id, 2);
    const next = await live(grid({ title: 'Next' }));
    expect((await itemOf(id))!.onSale).toBe(false);
    const [old, sku] = [skuOf('1GB/4d'), `${skuOf('1GB/4d')}-2`];
    expect((await variationsOf(next)).map((each) => each.sku)).toContain(sku);
    await mocks.marketplace('shopee', 'create', { items: [{ sku: old }, { sku }] });
    const [state] = (await mocks.marketplaceState('shopee')).orders;
    await db.runInTransaction((tx) =>
      worker.app.get(MarketplaceFetches).request(tx, 'SHOPEE', 'ORDER', [state!.id]),
    );
    await worker.runAllJobs();
    const bought = await db.orderItem.findMany({ include: { units: true, order: true } });
    const { id: productId, productCode } = catalogue.product('1GB/4d');
    expect(bought.map((each) => each.sku).sort()).toEqual([old, sku]);
    for (const each of bought) {
      expect(each).toMatchObject({ productId, order: { attentionReason: null } });
      expect(each.units).toHaveLength(1);
    }
    expect((await mocks.orders()).map((each) => each.productCode)).toEqual([productCode, productCode]);
  });

  it('uses the same number of statements for 1 variation and for 50', async () => {
    const count = async (draft: DraftBody) => {
      const id = await live(draft);
      const asked = await countQueries(() => archive(id, 2));
      return [asked.count, (await countQueries(() => run(id))).count];
    };
    const one = await count(catalogue.body(['1GB'], [4]));
    await db.channelConfig.update({ where: { channel: 'SHOPEE' }, data: { maxPriceRatio: null } });
    const days = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20];
    const many = catalogue.body(['1GB', '2GB', '3GB', 'Unlimited'], days);
    many.variations.length = 50;
    expect(await count(many)).toEqual(one);
  });

  it('needs listings.edit, as does sending again', async () => {
    const { id } = await listings.create(grid());
    const finance = await signIn(testApp.app, db, 'FINANCE');
    expect((await archive(id, 1, finance)).status).toBe(403);
    expect((await sync(id, finance)).status).toBe(403);
    const operations = await signIn(testApp.app, db, 'OPERATIONS');
    expect((await archive(id, 1, operations)).status).toBe(200);
  });
});
