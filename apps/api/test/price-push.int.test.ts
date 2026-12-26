import { UnrecoverableError } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelAdapter, Marketplace } from '../src/channels/channel-adapter.js';
import { ChannelAdapters } from '../src/channels/channels.module.js';
import { Clock } from '../src/clock.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { RetryLater } from '../src/outbox/handlers.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { type MarketplaceName, startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { overrider, type Prices, seedPrices } from './helpers/prices.js';
import { signIn, type Staff } from './helpers/staff.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

const TYPE = 'listing.prices_changed';
const HOUR = 60 * 60_000;

let testApp: TestApp;
let db: PrismaService;
let prices: Prices;
let mocks: TestProviderMock;
let worker: TestWorker;
let admin: Staff;
let set: ReturnType<typeof overrider>;

beforeAll(async () => {
  testApp = await startTestApp({ MARKETPLACE_TIMEOUT_MS: '700' });
  db = testApp.db;
  prices = await seedPrices(db);
  mocks = await startTestProvider();
  worker = await startTestWorker();
  admin = await signIn(testApp.app, db);
  set = overrider(admin, prices);
});

afterAll(async () => {
  await worker?.close();
  await mocks?.close();
  await testApp?.close();
  delete process.env.MARKETPLACE_TIMEOUT_MS;
});

beforeEach(async () => {
  await prices.reset();
  await db.integrationToken.deleteMany();
  await mocks.reset();
});

afterEach(() => vi.restoreAllMocks());

const nameOf = (channel: Marketplace) => channel.toLowerCase() as MarketplaceName;
/** What the marketplace asks for a product, or undefined if it was sent nothing. */
async function atMarketplace(name: string, channel: Marketplace = 'SHOPEE') {
  const { externalSkuId } = await prices.variation(name, channel);
  const price = (await mocks.marketplaceState(nameOf(channel))).prices[externalSkuId!];
  return price === undefined ? undefined : Number(price).toFixed(2);
}
const stateOf = async (name: string, channel: Marketplace = 'SHOPEE') => {
  const { pushStatus, lastPushedPriceMyr, pushError } = await prices.variation(name, channel);
  return [pushStatus, lastPushedPriceMyr?.toFixed(2), pushError];
};
const callsTo = async (channel: Marketplace) => {
  const { calls } = await mocks.marketplaceState(nameOf(channel));
  return calls.filter((path) => /update_price|price_quantity\/update/.test(path)).length;
};
const events = () => db.outboxEvent.findMany({ where: { type: TYPE }, orderBy: { id: 'asc' } });
/** Runs one job as the queue does, for the newest event of the listing or the one given. */
async function push(listingId = prices.shopee, eventId?: string) {
  const id = eventId ?? (await events()).filter((each) => each.entityId === listingId).at(-1)?.id;
  await worker.handlers.handle(TYPE, listingId, id ?? '00000000-0000-7000-8000-000000000000');
}
const lease = async () =>
  (await db.listing.findUniqueOrThrow({ where: { id: prices.shopee } })).pushLeasedUntil;
/** Does something while the marketplace is being called: before it answers, but after the reading. */
function during(channel: Marketplace, work: () => Promise<unknown>) {
  const adapter = worker.app.get(ChannelAdapters).of(channel);
  const send = adapter.updatePrices.bind(adapter);
  return vi.spyOn(adapter, 'updatePrices').mockImplementationOnce(async (...args) => {
    await work();
    return send(...args);
  });
}
/** Moves the worker's time by this much. */
function later(ms: number) {
  const clock = worker.app.get(Clock);
  const now = clock.now.bind(clock);
  vi.spyOn(clock, 'now').mockImplementation(async (tx) => new Date((await now(tx)).getTime() + ms));
}

describe('a changed price', () => {
  it.each(['SHOPEE', 'LAZADA'] as const)('reaches the seeded listing on %s', async (channel) => {
    await set({ '1GB/4d': '18.50', '3GB/12d': '110.00' }, { channel });
    await worker.runAllJobs();
    expect(await atMarketplace('1GB/4d', channel)).toBe('18.50');
    expect(await atMarketplace('3GB/12d', channel)).toBe('110.00');
    expect(await stateOf('1GB/4d', channel)).toEqual(['SYNCED', '18.50', null]);
    // Only what has changed.
    expect(Object.keys((await mocks.marketplaceState(nameOf(channel))).prices)).toHaveLength(2);
    expect(await callsTo(channel)).toBe(1);
  });

  it('reaches every listing when the rate changes', async () => {
    const { status } = await admin.put('/admin/settings/pricing', {
      markup: '1.5',
      usdMyrRate: '4.1',
      basedOn: prices.settingId,
    });
    expect(status).toBe(200);
    await worker.runAllJobs({ timeoutMs: 25_000 });
    const pushed = await db.listingVariation.count({
      where: { channel: { not: 'WEBSITE' }, pushStatus: 'SYNCED' },
    });
    expect(pushed).toBe(1140);
    const [shopee, lazada] = await Promise.all(
      (['shopee', 'lazada'] as const).map((name) => mocks.marketplaceState(name)),
    );
    expect(Object.keys(shopee!.prices)).toHaveLength(570);
    expect(Object.keys(lazada!.prices)).toHaveLength(570);
    // USD 2.88 x 1.5 x 4.1
    expect(await atMarketplace('1GB/4d')).toBe('17.71');
  });

  it('ends with the latest of three quick edits', async () => {
    await set({ '1GB/4d': '18.00' });
    await set({ '1GB/4d': '19.00' });
    await set({ '1GB/4d': '20.00' });
    await worker.runAllJobs();
    expect(await atMarketplace('1GB/4d')).toBe('20.00');
    expect(await stateOf('1GB/4d')).toEqual(['SYNCED', '20.00', null]);
  });

  it('is not sent for the website', async () => {
    await set({ '1GB/4d': '18.00' }, { channel: 'WEBSITE' });
    await worker.runAllJobs();
    expect(await callsTo('SHOPEE') + (await callsTo('LAZADA'))).toBe(0);
  });

  it('is not sent without the ids of the marketplace', async () => {
    await set({ '1GB/4d': '18.00', '1GB/5d': '22.00' });
    const { id } = await prices.variation('1GB/4d');
    await db.listingVariation.update({ where: { id }, data: { externalSkuId: null } });
    await push();
    expect(await stateOf('1GB/4d')).toEqual(['PENDING', '17.28', null]);
    expect(await stateOf('1GB/5d')).toEqual(['SYNCED', '22.00', null]);
  });

  it('uses the same number of statements for 1 price and for many', async () => {
    await set({ '1GB/4d': '20.00' });
    await push();
    const count = async (names: Record<string, string>) => {
      await set(names);
      return (await countQueries(() => push())).count;
    };
    const one = await count({ '1GB/4d': '21.00' });
    const { id: settingId } = await db.pricingSetting.findFirstOrThrow();
    await admin.put('/admin/settings/pricing', { markup: '1.5', usdMyrRate: '4.1', basedOn: settingId });
    const { count: many } = await countQueries(() => push());
    expect(await db.listingVariation.count({ where: { listingId: prices.shopee, pushStatus: 'PENDING' } })).toBe(0);
    expect(many).toBe(one);
  });
});

describe('the lease of a push', () => {
  /** A Lazada listing with this many prices to send, one of which Lazada may refuse. */
  async function pending(count: number, isOneBad = false) {
    const { listingId } = await prices.variation('1GB/4d', 'LAZADA');
    const ids = (
      await db.listingVariation.findMany({ where: { listingId }, take: count, orderBy: { id: 'asc' } })
    ).map(({ id }) => id);
    expect(ids).toHaveLength(count);
    await db.listingVariation.updateMany({
      where: { id: { in: ids } },
      data: { pushStatus: 'PENDING' },
    });
    if (isOneBad) {
      await db.listingVariation.update({ where: { id: ids[0]! }, data: { externalSkuId: 'GONE' } });
    }
    return listingId;
  }

  it('costs no statements for more calls to the marketplace', async () => {
    // Takes a token.
    await push(await pending(1));
    const count = async (...args: Parameters<typeof pending>) => {
      const listingId = await pending(...args);
      const before = await callsTo('LAZADA');
      const { count: statements } = await countQueries(() => push(listingId));
      return [statements, (await callsTo('LAZADA')) - before];
    };
    const [one] = await count(1);
    expect(await count(50)).toEqual([one, 3]);
    expect(await count(20, true)).toEqual([one, 21]);
  });

  it('is renewed by a slow push, which keeps it', async () => {
    const listingId = await pending(50);
    const clock = worker.app.get(Clock);
    const monotonic = clock.monotonic.bind(clock);
    let passed = 0;
    vi.spyOn(clock, 'monotonic').mockImplementation(() => monotonic() + passed);
    const until = async () =>
      (await db.listing.findUniqueOrThrow({ where: { id: listingId } })).pushLeasedUntil!.getTime();
    const adapter = worker.app.get(ChannelAdapters).of('LAZADA');
    const send = adapter.updatePrices.bind(adapter);
    const left: number[] = [];
    vi.spyOn(adapter, 'updatePrices').mockImplementationOnce(async (item, list, between) => {
      const start = await until();
      return send(item, list, async () => {
        passed += 2 * 60_000;
        await between?.();
        left.push(Math.round(((await until()) - start) / 60_000));
      });
    });
    await push(listingId);
    // Not after 2 minutes, and after 4 for another 5.
    expect(left).toEqual([0, 4]);
    expect(await db.listingVariation.count({ where: { listingId, pushStatus: 'PENDING' } })).toBe(0);
    expect(await until().catch(() => null)).toBeNull();
  });

  it('can be taken over once it has ended', async () => {
    await set({ '1GB/4d': '18.00' });
    const leaseUntil = (ms: number) =>
      db.listing.update({
        where: { id: prices.shopee },
        data: { pushLeasedUntil: new Date(Date.now() + ms) },
      });
    await leaseUntil(60_000);
    await expect(push()).rejects.toBeInstanceOf(RetryLater);
    await leaseUntil(-1000);
    await push();
    expect(await stateOf('1GB/4d')).toEqual(['SYNCED', '18.00', null]);
    expect(await lease()).toBeNull();
  });
});

describe('a push that overlaps', () => {
  it('an edit leaves the price PENDING, and sends the new one after it', async () => {
    await set({ '1GB/4d': '18.00' });
    during('SHOPEE', () => set({ '1GB/4d': '19.00' }));
    await push();
    expect(await atMarketplace('1GB/4d')).toBe('18.00');
    expect(await stateOf('1GB/4d')).toEqual(['PENDING', '17.28', null]);
    // The first one, the edit's own, and one from the push that found its price outdated.
    expect(await events()).toHaveLength(3);
    await worker.runAllJobs();
    expect(await atMarketplace('1GB/4d')).toBe('19.00');
    expect(await stateOf('1GB/4d')).toEqual(['SYNCED', '19.00', null]);
  });

  it('an edit back to the last accepted price sends that again', async () => {
    await set({ '1GB/4d': '18.00' });
    during('SHOPEE', () => set({ '1GB/4d': null }));
    await push();
    expect(await atMarketplace('1GB/4d')).toBe('18.00');
    await worker.runAllJobs();
    expect(await atMarketplace('1GB/4d')).toBe('17.28');
    expect(await stateOf('1GB/4d')).toEqual(['SYNCED', '17.28', null]);
  });

  it('an edit of another price sends that too', async () => {
    await set({ '1GB/4d': '18.00' });
    during('SHOPEE', () => set({ '1GB/5d': '22.00' }));
    await push();
    expect(await stateOf('1GB/4d')).toEqual(['SYNCED', '18.00', null]);
    await push();
    expect(await stateOf('1GB/5d')).toEqual(['SYNCED', '22.00', null]);
  });

  it('an edit ignores a refusal of the old price', async () => {
    await set({ '1GB/4d': '18.00' });
    const { id, externalSkuId } = await prices.variation('1GB/4d');
    await db.listingVariation.update({ where: { id }, data: { externalSkuId: 'GONE' } });
    during('SHOPEE', () => set({ '1GB/4d': '19.00' }));
    await push();
    expect((await stateOf('1GB/4d'))[0]).toBe('PENDING');
    await db.listingVariation.update({ where: { id }, data: { externalSkuId } });
  });

  it('another push makes that one try later, so only one sends', async () => {
    await set({ '1GB/4d': '18.00' });
    let second: unknown;
    during('SHOPEE', async () => {
      second = await push().catch((error: unknown) => error);
    });
    await push();
    expect(second).toBeInstanceOf(RetryLater);
    expect(await callsTo('SHOPEE')).toBe(1);
    expect(await lease()).toBeNull();
  });

  it('another push ends if a newer job waits already', async () => {
    await set({ '1GB/4d': '18.00' });
    await set({ '1GB/4d': '19.00' });
    const [first] = await events();
    during('SHOPEE', async () => {
      await expect(push(prices.shopee, first!.id)).resolves.toBeUndefined();
    });
    await push();
    expect(await callsTo('SHOPEE')).toBe(1);
  });

  it('a push that took over its lease saves nothing', async () => {
    await set({ '1GB/4d': '18.00' });
    const until = new Date(Date.now() + HOUR);
    during('SHOPEE', () =>
      db.listing.update({ where: { id: prices.shopee }, data: { pushLeasedUntil: until } }),
    );
    await push();
    expect((await stateOf('1GB/4d'))[0]).toBe('PENDING');
    expect(await lease()).toEqual(until);
    await db.listing.update({ where: { id: prices.shopee }, data: { pushLeasedUntil: null } });
  });

  it('a cost change that breaks the listing holds back what comes next', async () => {
    await set({ '1GB/4d': '18.00' });
    await db.listing.update({ where: { id: prices.shopee }, data: { limitBreach: true } });
    await push();
    expect(await callsTo('SHOPEE')).toBe(0);
    expect(await stateOf('1GB/4d')).toEqual(['PENDING', '17.28', null]);
    // Any change works the breach out again. This one ends it, and brings what was held back.
    await set({ '1GB/5d': '22.00' });
    await worker.runAllJobs();
    expect(await stateOf('1GB/4d')).toEqual(['SYNCED', '18.00', null]);
  });
});

describe('a refused price', () => {
  /** All prices of a Lazada listing with at least 20 variations, one of which Lazada doesn't know. */
  async function refuseOne(channel: Marketplace) {
    const listing = await db.listing.findFirstOrThrow({
      where: { variations: { some: { channel, productId: prices.productId('1GB/4d') } } },
      include: { variations: true },
    });
    const chosen = listing.variations.slice(0, 20);
    const bad = chosen[7]!;
    await db.listingVariation.update({ where: { id: bad.id }, data: { externalSkuId: 'GONE' } });
    await db.listingVariation.updateMany({
      where: { id: { in: chosen.map(({ id }) => id) } },
      data: { pushStatus: 'PENDING' },
    });
    const ofListing = async (pushStatus: 'PENDING' | 'SYNCED' | 'FAILED') =>
      db.listingVariation.findMany({ where: { listingId: listing.id, pushStatus } });
    return { listing, bad, ofListing };
  }

  it.each([
    ['LAZADA', 1 + 20],
    ['SHOPEE', 1],
  ] as const)('on %s marks only that one FAILED, of 20', async (channel, calls) => {
    const { listing, bad, ofListing } = await refuseOne(channel);
    await push(listing.id);
    const failed = await ofListing('FAILED');
    expect(failed.map(({ id }) => id)).toEqual([bad.id]);
    expect(failed[0]!.pushError).toMatch(channel === 'LAZADA' ? /501/ : /Wrong model_id/);
    expect(await ofListing('PENDING')).toEqual([]);
    expect(await callsTo(channel)).toBe(calls);
    // Not sent again by itself.
    await push(listing.id);
    expect(await callsTo(channel)).toBe(calls);
  });

  it('is sent again when staff ask for it', async () => {
    const { listing, bad, ofListing } = await refuseOne('LAZADA');
    await push(listing.id);
    const externalSkuId = bad.externalSkuId;
    await db.listingVariation.update({ where: { id: bad.id }, data: { externalSkuId } });
    const { status, body } = await admin.post('/admin/prices/push', { listingId: listing.id });
    expect([status, body]).toEqual([200, { queued: 1 }]);
    await worker.runAllJobs();
    expect(await ofListing('SYNCED')).toHaveLength(listing.variations.length);
    expect(await db.auditLog.findMany({ where: { action: 'price.push' } })).toMatchObject([
      { actorId: admin.user.id, entity: 'Listing', entityId: listing.id },
    ]);
    const again = await admin.post('/admin/prices/push', { listingId: listing.id });
    expect([again.status, again.body.code]).toEqual([409, 'NOTHING_FAILED']);
  });

  it('is sent again after an edit', async () => {
    await set({ '1GB/4d': '18.00' });
    const { id } = await prices.variation('1GB/4d');
    await db.listingVariation.update({
      where: { id },
      data: { pushStatus: 'FAILED', pushError: 'test' },
    });
    await set({ '1GB/4d': '19.00' });
    expect(await stateOf('1GB/4d')).toEqual(['PENDING', '17.28', null]);
  });
});

describe('asking for a push', () => {
  const ask = (listingId: unknown, staff = admin) => staff.post('/admin/prices/push', { listingId });

  it('is refused for what cannot be pushed', async () => {
    const website = await db.listing.findFirstOrThrow({ where: { channel: 'WEBSITE' } });
    const codeOf = async (listingId: unknown) => (await ask(listingId)).body.code;
    expect(await codeOf('01a2a921-6049-7827-8015-1572f57df12b')).toBe('LISTING_NOT_FOUND');
    expect(await codeOf('x')).toBe('INVALID_INPUT');
    expect(await codeOf(website.id)).toBe('NOT_ON_MARKETPLACE');
    await db.listing.update({ where: { id: prices.shopee }, data: { limitBreach: true } });
    expect(await codeOf(prices.shopee)).toBe('LIMIT_BREACH');
  });

  it('needs prices.edit', async () => {
    const finance = await signIn(testApp.app, db, 'FINANCE');
    expect((await ask(prices.shopee, finance)).status).toBe(403);
    const operations = await signIn(testApp.app, db, 'OPERATIONS');
    expect((await ask(prices.shopee, operations)).status).toBe(409);
  });
});

describe('a marketplace that gives no answer', () => {
  it.each([
    ['SHOPEE', 'timeout_after_accept'],
    ['SHOPEE', 'rate_limited'],
    ['LAZADA', 'timeout_after_accept'],
    ['LAZADA', 'rate_limited'],
    ['LAZADA', 'fail'],
  ] as const)('%s, %s: the price stays PENDING and is sent again', async (channel, behaviour) => {
    await set({ '1GB/4d': '18.00', '1GB/5d': '22.00' }, { channel });
    // Takes a token, so that only the call for prices is affected.
    const listing = await prices.variation('1GB/4d', channel);
    await mocks.scenario(`${nameOf(channel)}.products`, behaviour);
    const error = await push(listing.listingId).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(RetryLater);
    expect((error as RetryLater).delayMs).toBeGreaterThanOrEqual(60_000);
    expect(await stateOf('1GB/4d', channel)).toEqual(['PENDING', '17.28', expect.any(String)]);
    expect(await callsTo(channel)).toBe(1);
    later(61_000);
    await worker.runAllJobs();
    expect(await stateOf('1GB/4d', channel)).toEqual(['SYNCED', '18.00', null]);
    const { pushFailingSince } = await db.listing.findUniqueOrThrow({
      where: { id: listing.listingId },
    });
    expect(pushFailingSince).toBeNull();
  });

  it('holds back an edit for 60 seconds, as the old price may still take effect', async () => {
    await set({ '1GB/4d': '18.00' });
    await mocks.scenario('shopee.products', 'timeout_after_accept');
    await expect(push()).rejects.toBeInstanceOf(RetryLater);
    await set({ '1GB/4d': '19.00' });
    await expect(push()).rejects.toBeInstanceOf(RetryLater);
    later(50_000);
    await expect(push()).rejects.toBeInstanceOf(RetryLater);
    expect(await callsTo('SHOPEE')).toBe(1);
    vi.restoreAllMocks();
    later(61_000);
    await worker.runAllJobs();
    expect(await callsTo('SHOPEE')).toBe(2);
    expect(await atMarketplace('1GB/4d')).toBe('19.00');
    expect(await stateOf('1GB/4d')).toEqual(['SYNCED', '19.00', null]);
  });

  it('holds back an edit too that came during the call', async () => {
    await set({ '1GB/4d': '18.00' });
    await mocks.scenario('shopee.products', 'timeout_after_accept');
    during('SHOPEE', () => set({ '1GB/4d': '19.00' }));
    await push();
    await expect(push()).rejects.toBeInstanceOf(RetryLater);
    expect(await callsTo('SHOPEE')).toBe(1);
    later(61_000);
    await worker.runAllJobs();
    expect(await stateOf('1GB/4d')).toEqual(['SYNCED', '19.00', null]);
  });

  it('keeps what was accepted before', async () => {
    const { listingId } = await prices.variation('1GB/4d', 'LAZADA');
    await db.listingVariation.updateMany({ where: { listingId }, data: { pushStatus: 'PENDING' } });
    const adapter = worker.app.get(ChannelAdapters).of('LAZADA');
    const send = adapter.updatePrices.bind(adapter);
    vi.spyOn(adapter, 'updatePrices').mockImplementationOnce(async (item, list, between) => {
      let calls = 0;
      return send(item, list, async () => {
        await between?.();
        if (++calls === 1) await mocks.scenario('lazada.products', 'fail');
      });
    });
    await expect(push(listingId)).rejects.toBeInstanceOf(RetryLater);
    const count = (pushStatus: 'PENDING' | 'SYNCED') =>
      db.listingVariation.count({ where: { listingId, pushStatus } });
    expect(await count('PENDING')).toBe(20);
    expect(await count('SYNCED')).toBeGreaterThan(0);
  });

  it('is given up after 24 hours, and staff can start again', async () => {
    await set({ '1GB/4d': '18.00' });
    await mocks.scenario('shopee.products', 'fail', 3);
    await expect(push()).rejects.toBeInstanceOf(RetryLater);
    later(23 * HOUR);
    await expect(push()).rejects.toBeInstanceOf(RetryLater);
    vi.restoreAllMocks();
    later(25 * HOUR);
    await expect(push()).rejects.toBeInstanceOf(UnrecoverableError);
    expect(await stateOf('1GB/4d')).toEqual(['FAILED', '17.28', expect.stringContaining('24 hours')]);
    vi.restoreAllMocks();
    expect((await admin.post('/admin/prices/push', { listingId: prices.shopee })).status).toBe(200);
    await mocks.scenario('shopee.products', 'fail');
    // The 24 hours start again.
    later(26 * HOUR);
    await expect(push()).rejects.toThrow('HTTP 500');
    expect((await stateOf('1GB/4d'))[0]).toBe('PENDING');
  });

  it('does not count the time that prices were held back', async () => {
    await set({ '1GB/4d': '18.00' });
    await mocks.scenario('shopee.products', 'fail', 2);
    await expect(push()).rejects.toBeInstanceOf(RetryLater);
    await db.listing.update({
      where: { id: prices.shopee },
      data: {
        limitBreach: true,
        pushFailingSince: new Date(Date.now() - 48 * HOUR),
        pushLeasedUntil: null,
      },
    });
    await set({ '1GB/5d': '22.00' });
    await expect(push()).rejects.toThrow('HTTP 500');
    expect((await stateOf('1GB/4d'))[0]).toBe('PENDING');
  });

  it('frees the listing after 60 seconds if something else goes wrong during the calls', async () => {
    await set({ '1GB/4d': '18.00' });
    const adapter: ChannelAdapter = worker.app.get(ChannelAdapters).of('SHOPEE');
    vi.spyOn(adapter, 'updatePrices').mockRejectedValueOnce(new Error('bug'));
    await expect(push()).rejects.toThrow('bug');
    expect((await stateOf('1GB/4d'))[0]).toBe('PENDING');
    const left = (await lease())!.getTime() - Date.now();
    expect(left).toBeGreaterThan(50_000);
    expect(left).toBeLessThanOrEqual(60_000);
  });
});

describe('the sweep', () => {
  const sweep = async () => {
    await db.$executeRaw`TRUNCATE "OutboxEvent"`;
    return (await worker.app.get(Sweeper).runOnce())['price-pushes'];
  };
  const change = (data: object) => db.listing.update({ where: { id: prices.shopee }, data });

  it('brings back prices whose job was lost', async () => {
    await set({ '1GB/4d': '18.00' });
    expect(await sweep()).toBe(1);
    await worker.runAllJobs();
    expect(await stateOf('1GB/4d')).toEqual(['SYNCED', '18.00', null]);
    expect(await sweep()).toBe(0);
  });

  it('leaves alone what has a recent event', async () => {
    await set({ '1GB/4d': '18.00' });
    await db.outboxEvent.updateMany({ data: { publishedAt: new Date() } });
    const run = async () => (await worker.app.get(Sweeper).runOnce())['price-pushes'];
    expect(await run()).toBe(0);
    await db.outboxEvent.updateMany({ data: { createdAt: new Date(Date.now() - 11 * 60_000) } });
    expect(await run()).toBe(1);
  });

  it('leaves out listings that must not be pushed, and prices that failed', async () => {
    await set({ '1GB/4d': '18.00' });
    await change({ limitBreach: true });
    expect(await sweep()).toBe(0);
    await change({ limitBreach: false, status: 'ARCHIVED' });
    expect(await sweep()).toBe(0);
    await change({ status: 'LIVE' });
    await db.listingVariation.updateMany({
      where: { pushStatus: 'PENDING' },
      data: { pushStatus: 'FAILED' },
    });
    expect(await sweep()).toBe(0);
  });
});
