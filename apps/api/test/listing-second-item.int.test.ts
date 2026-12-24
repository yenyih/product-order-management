// What keeps a listing from getting a second item, or one that is on sale without anyone knowing.
import { Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Marketplace, MarketplaceError } from '../src/channels/channel-adapter.js';
import { ChannelAdapters } from '../src/channels/channels.module.js';
import { ListingLeases } from '../src/channels/listing-leases.js';
import { Clock } from '../src/clock.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { RetryLater } from '../src/outbox/handlers.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { type Catalogue, type DraftBody, lister, seedCatalogue } from './helpers/listings.js';
import { type MarketplaceName, startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { signIn, type Staff } from './helpers/staff.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

const TYPE = 'listing.publish_requested';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MARKETPLACES = ['SHOPEE', 'LAZADA'] as const;
const CREATE = { SHOPEE: '/product/add_item', LAZADA: '/product/create' };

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
  await mocks.marketplace('shopee', 'empty', {});
  await mocks.marketplace('lazada', 'empty', {});
});

afterEach(() => vi.restoreAllMocks());

const nameOf = (channel: Marketplace) => channel.toLowerCase() as MarketplaceName;
const grid = (over: Partial<DraftBody> = {}) => catalogue.body(['1GB', '2GB'], [4, 5], over);
const row = (id: string) => db.listing.findUniqueOrThrow({ where: { id } });
const act = async (id: string, action: 'publish' | 'archive' | 'sync') => {
  const { version } = await row(id);
  const { status, body } = await admin.post(
    `/admin/listings/${id}/${action}`,
    action === 'sync' ? undefined : { version },
  );
  if (status !== 200) throw new Error(JSON.stringify(body));
};
async function published(draft: DraftBody = grid()) {
  const { id } = await listings.create(draft);
  await act(id, 'publish');
  return id;
}
/** Runs one job as the queue does, for the newest event of the listing. Returns its error. */
async function run(id: string): Promise<unknown> {
  const event = await db.outboxEvent.findFirstOrThrow({
    where: { type: TYPE, entityId: id },
    orderBy: { id: 'desc' },
  });
  return worker.handlers.handle(TYPE, id, event.id).catch((error: unknown) => error);
}
/** Moves the worker's time to this long after the start. */
function at(ms: number) {
  vi.restoreAllMocks();
  const clock = worker.app.get(Clock);
  const now = clock.now.bind(clock);
  vi.spyOn(clock, 'now').mockImplementation(async (tx) => new Date((await now(tx)).getTime() + ms));
}
const adapterOf = (channel: Marketplace) => worker.app.get(ChannelAdapters).of(channel);

interface Item {
  title: string;
  onSale: boolean;
  skus: { sku: string }[];
}
const items = async (channel: Marketplace) =>
  Object.entries((await mocks.marketplaceState(nameOf(channel))).published) as [string, Item][];
/** How often the marketplace was asked to make an item. */
const creates = async (channel: Marketplace) =>
  (await mocks.marketplaceState(nameOf(channel))).calls.filter((path) =>
    path.endsWith(CREATE[channel]),
  ).length;
const isLate = (channel: Marketplace, late: boolean) =>
  mocks.marketplace(nameOf(channel), 'late_lookup', { late });
const change = (channel: Marketplace, id: string, body: object) =>
  mocks.marketplace(nameOf(channel), 'item', { id, ...body });
/** What the calls about items do, one after the other. */
const answers = (channel: Marketplace, ...behaviours: string[]) =>
  behaviours.reduce(
    (before, each) => before.then(() => mocks.scenario(`${nameOf(channel)}.products`, each)),
    Promise.resolve(),
  );
/** The rule of this file. */
async function expectSafe(id: string) {
  const { channel, status } = await row(id);
  const made = await items(channel as Marketplace);
  expect(made.length).toBeLessThanOrEqual(1);
  if (status === 'DRAFT') expect(made.some(([, { onSale }]) => onSale)).toBe(false);
}
/** The marketplace makes the item, but its answer is lost, and searches don't show the item yet. */
async function lostAnswer(channel: Marketplace, draft: Partial<DraftBody> = {}) {
  const id = await published(grid({ channel, ...draft }));
  await isLate(channel, true);
  await answers(channel, 'success', 'timeout_after_accept');
  expect(await run(id)).toBeInstanceOf(RetryLater);
  expect(await items(channel)).toHaveLength(1);
  return id;
}
/** Stops after the item was made, before anything about it is saved. */
function crashAfterCreating(channel: Marketplace) {
  const adapter = adapterOf(channel);
  const create = adapter.publishListing.bind(adapter);
  const crash = async () => {
    throw new Error('crash');
  };
  vi.spyOn(adapter, 'publishListing').mockImplementationOnce(async (input, found) => {
    await create(input, found, crash);
    return crash() as never;
  });
}

describe.each(MARKETPLACES)('one item only, on %s', (channel) => {
  /** Nothing is made again while the item doesn't show, and once it does it is used. */
  async function expectAdopted(id: string, from: number) {
    at(from);
    expect(await run(id)).toBeInstanceOf(RetryLater);
    await expectSafe(id);
    at(from + 3 * MINUTE);
    expect(await run(id)).toBeInstanceOf(RetryLater);
    expect(await creates(channel)).toBe(1);
    expect((await row(id)).status).toBe('PUBLISHING');
    await isLate(channel, false);
    at(from + 5 * MINUTE);
    await worker.runAllJobs();
    expect(await creates(channel)).toBe(1);
    expect(await row(id)).toMatchObject({ status: 'LIVE', marketplaceStatus: 'SYNCED' });
    await expectSafe(id);
  }

  it('after a crash that follows the create', async () => {
    const id = await published(grid({ channel }));
    await isLate(channel, true);
    crashAfterCreating(channel);
    expect(await run(id)).toMatchObject({ message: 'crash' });
    expect(await items(channel)).toHaveLength(1);
    await expectAdopted(id, 61_000);
  });

  it('after a worker died, and its lease has ended', async () => {
    const id = await published(grid({ channel }));
    await isLate(channel, true);
    crashAfterCreating(channel);
    vi.spyOn(worker.app.get(ListingLeases), 'release').mockResolvedValue();
    await run(id);
    await expectAdopted(id, 5 * MINUTE + 1000);
  });

  it('after a database error that follows the create', async () => {
    const id = await published(grid({ channel }));
    await isLate(channel, true);
    vi.spyOn(worker.app.get(PrismaService), 'runInTransaction').mockRejectedValueOnce(
      new Error('no database'),
    );
    expect(await run(id)).toMatchObject({ message: 'no database' });
    // Shopee's id was saved on the way.
    if (channel === 'SHOPEE') await db.listing.update({ where: { id }, data: { externalItemId: null } });
    await expectAdopted(id, 61_000);
  });

  it("with the sweep's job beside a waiting one", async () => {
    const id = await published(grid({ channel }));
    await answers(channel, 'success', 'fail');
    expect(await run(id)).toBeInstanceOf(RetryLater);
    const waiting = await db.outboxEvent.findFirstOrThrow({ where: { entityId: id } });
    await db.outboxEvent.updateMany({
      data: { publishedAt: new Date(), createdAt: new Date(Date.now() - 11 * MINUTE) },
    });
    expect((await worker.app.get(Sweeper).runOnce()).listings).toBe(1);

    await isLate(channel, true);
    at(15 * MINUTE);
    await answers(channel, 'success', 'timeout_after_accept');
    expect(await run(id)).toBeInstanceOf(RetryLater);
    expect(await items(channel)).toHaveLength(1);

    at(19 * MINUTE);
    await worker.handlers.handle(TYPE, id, waiting.id).catch(() => {});
    expect(await creates(channel)).toBe(2);
    expect((await row(id)).status).toBe('PUBLISHING');
    await expectSafe(id);
  });

  it('when staff publish again after it was given up', async () => {
    const id = await published(grid({ channel }));
    await answers(channel, 'success', 'fail');
    expect(await run(id)).toBeInstanceOf(RetryLater);
    await isLate(channel, true);
    at(25 * HOUR);
    await answers(channel, 'success', 'timeout_after_accept');
    expect(await run(id)).toBeInstanceOf(UnrecoverableError);
    expect((await row(id)).marketplaceStatus).toBe('FAILED');
    await act(id, 'publish');

    at(25 * HOUR + 2 * MINUTE);
    expect(await run(id)).toBeInstanceOf(RetryLater);
    expect(await creates(channel)).toBe(2);
    expect((await row(id)).status).toBe('PUBLISHING');
    await expectSafe(id);
    await isLate(channel, false);
    at(25 * HOUR + 4 * MINUTE);
    await worker.runAllJobs();
    expect((await row(id)).status).toBe('LIVE');
    await expectSafe(id);
  });

  it('keeps the time of the create through sync as well', async () => {
    const id = await lostAnswer(channel);
    const { createSentAt } = await row(id);
    expect(createSentAt).toBeInstanceOf(Date);
    await db.listing.update({ where: { id }, data: { marketplaceStatus: 'FAILED' } });
    await act(id, 'sync');
    expect((await row(id)).createSentAt).toEqual(createSentAt);
  });

  it('is not sent before the time of the create is saved', async () => {
    const id = await published(grid({ channel }));
    let saved: Date | null = null;
    const adapter = adapterOf(channel);
    const create = adapter.publishListing.bind(adapter);
    vi.spyOn(adapter, 'publishListing').mockImplementationOnce(async (...args) => {
      saved = (await row(id)).createSentAt;
      return create(...args);
    });
    await run(id);
    expect(saved).toBeInstanceOf(Date);
  });

  it('is sent without delay if only lookups have failed so far', async () => {
    const id = await published(grid({ channel }));
    await answers(channel, 'fail');
    expect(await run(id)).toBeInstanceOf(RetryLater);
    const { createSentAt } = await row(id);
    at(61_000);
    // At the first try, not only at the end of ten minutes.
    expect(await run(id)).toBeUndefined();
    expect((await row(id)).status).toBe('LIVE');
    expect(createSentAt).toBeNull();
    await expectSafe(id);
  });

  it('is sent without delay after a definite refusal', async () => {
    const id = await published(grid({ channel }));
    await answers(channel, 'success', 'refused');
    expect(await run(id)).toBeUndefined();
    expect(await row(id)).toMatchObject({ status: 'DRAFT', createSentAt: null });
    await act(id, 'publish');
    await worker.runAllJobs();
    expect((await row(id)).status).toBe('LIVE');
    await expectSafe(id);
  });

  it('is sent again after ten minutes without a trace of it', async () => {
    const id = await published(grid({ channel }));
    await answers(channel, 'success', 'fail');
    expect(await run(id)).toBeInstanceOf(RetryLater);
    at(9 * MINUTE);
    expect(await run(id)).toBeInstanceOf(RetryLater);
    expect(await creates(channel)).toBe(1);
    at(11 * MINUTE);
    await worker.runAllJobs();
    expect(await creates(channel)).toBe(2);
    expect((await row(id)).status).toBe('LIVE');
  });
});

describe.each(MARKETPLACES)('a limit broken by a new cost, on %s', (channel) => {
  const breach = (id: string, limitBreach = true) =>
    db.listing.update({ where: { id }, data: { limitBreach } });

  it('keeps the listing after a time-out, and off its draft once the item shows', async () => {
    const id = await lostAnswer(channel);
    await breach(id);
    at(61_000);
    expect(await run(id)).toBeInstanceOf(RetryLater);
    expect(await row(id)).toMatchObject({ status: 'PUBLISHING', marketplaceStatus: 'PENDING' });
    await isLate(channel, false);
    at(3 * MINUTE);
    expect(await run(id)).toBeUndefined();
    const { status, marketplace, actions } = await listings.detail(id);
    expect([status, marketplace.status]).toEqual(['PUBLISHING', 'FAILED']);
    expect(marketplace.error).toMatch(/limit.*(archive|price)/i);
    expect(marketplace.itemId).toBe((await items(channel))[0]![0]);
    expect(actions).toEqual(expect.arrayContaining(['SYNC', 'ARCHIVE']));
    expect(await db.listingVariation.count({ where: { listingId: id, active: true } })).toBe(4);
    await expectSafe(id);

    // The price was fixed.
    await breach(id, false);
    await act(id, 'sync');
    await worker.runAllJobs();
    expect(await row(id)).toMatchObject({ status: 'LIVE', marketplaceStatus: 'SYNCED' });
    expect((await items(channel))[0]![1].onSale).toBe(true);
  });

  it('or staff archive it, which takes the item off sale', async () => {
    const id = await lostAnswer(channel);
    await breach(id);
    await isLate(channel, false);
    at(3 * MINUTE);
    await run(id);
    await act(id, 'archive');
    await worker.runAllJobs();
    expect(await row(id)).toMatchObject({ status: 'ARCHIVED', marketplaceStatus: 'SYNCED' });
    expect((await items(channel)).map(([, { onSale }]) => onSale)).toEqual([false]);
  });

  it('makes it a draft once no item can exist any more', async () => {
    const id = await published(grid({ channel }));
    await answers(channel, 'success', 'fail');
    expect(await run(id)).toBeInstanceOf(RetryLater);
    await breach(id);
    at(9 * MINUTE);
    expect(await run(id)).toBeInstanceOf(RetryLater);
    expect((await row(id)).status).toBe('PUBLISHING');
    at(11 * MINUTE);
    expect(await run(id)).toBeUndefined();
    expect(await row(id)).toMatchObject({ status: 'DRAFT', marketplaceStatus: 'FAILED' });
    await expectSafe(id);
  });
});

describe.each(MARKETPLACES)('an item that does not fit its listing, on %s', (channel) => {
  it.each(['some', 'foreign'])('is shown, and not left on sale unseen: %s SKUs', async (kind) => {
    const id = await lostAnswer(channel);
    const variations = await db.listingVariation.findMany({ where: { listingId: id } });
    const skus = variations.map(({ sku }) => sku);
    const [[itemId]] = (await items(channel)) as [[string, Item]];
    await isLate(channel, false);
    if (channel === 'SHOPEE') {
      // Its first call had made no variations yet. This time, only the last answer is lost.
      at(61_000);
      await answers(channel, 'success', 'success', 'success', 'timeout_after_accept');
      expect(await run(id)).toBeInstanceOf(RetryLater);
    }
    await change(channel, itemId, { skus: kind === 'some' ? skus.slice(1) : [...skus, 'OTHER'] });
    at(5 * MINUTE);
    expect(await run(id)).toBeUndefined();
    const { status, marketplace } = await listings.detail(id);
    expect([status, marketplace.status]).toEqual(['PUBLISHING', 'FAILED']);
    expect(marketplace.error).toMatch(/other variations.*archive/i);
    await expectSafe(id);
    await act(id, 'archive');
    await worker.runAllJobs();
    expect((await items(channel)).map(([, { onSale }]) => onSale)).toEqual([false]);
  });

  it('gets the title of now when it is adopted', async () => {
    const id = await lostAnswer(channel);
    // As from a try with an older title.
    await db.listing.update({ where: { id }, data: { title: 'The title of now' } });
    await isLate(channel, false);
    at(61_000);
    await worker.runAllJobs();
    expect(await row(id)).toMatchObject({ status: 'LIVE', marketplaceStatus: 'SYNCED' });
    expect((await items(channel))[0]![1].title).toBe('The title of now');
  });
});

describe('a create that is refused because the SKUs exist', () => {
  it('means that there is an item, also if the lookup still shows none', async () => {
    const id = await lostAnswer('LAZADA');
    at(11 * MINUTE);
    expect(await run(id)).toBeInstanceOf(RetryLater);
    expect(await creates('LAZADA')).toBe(2);
    expect(await row(id)).toMatchObject({
      status: 'PUBLISHING',
      marketplaceStatus: 'PENDING',
      createSentAt: expect.any(Date),
    });
    await expectSafe(id);
    await isLate('LAZADA', false);
    at(13 * MINUTE);
    await worker.runAllJobs();
    expect((await row(id)).status).toBe('LIVE');
  });

  /** Lazada says so eleven minutes after it made the item, and goes on hiding it. */
  const saidToExist = async () => {
    const id = await lostAnswer('LAZADA');
    at(11 * MINUTE);
    expect(await run(id)).toBeInstanceOf(RetryLater);
    return id;
  };

  it('is remembered when a new cost breaks a limit', async () => {
    const id = await saidToExist();
    await db.listing.update({ where: { id }, data: { limitBreach: true } });
    at(22 * MINUTE);
    expect(await run(id)).toBeInstanceOf(RetryLater);
    expect((await row(id)).status).toBe('PUBLISHING');
    at(25 * HOUR);
    expect(await run(id)).toBeInstanceOf(UnrecoverableError);
    expect(await row(id)).toMatchObject({
      status: 'PUBLISHING',
      marketplaceStatus: 'FAILED',
      marketplaceError: expect.stringMatching(/check at the marketplace/i),
      isSaidToExist: true,
    });
    // Without the breach, publishing again makes none either.
    await db.listing.update({ where: { id }, data: { limitBreach: false } });
    await act(id, 'publish');
    at(26 * HOUR);
    expect(await run(id)).toBeInstanceOf(RetryLater);
    expect(await creates('LAZADA')).toBe(2);
    await expectSafe(id);

    await isLate('LAZADA', false);
    at(27 * HOUR);
    await worker.runAllJobs();
    expect(await row(id)).toMatchObject({ status: 'LIVE', isSaidToExist: false });
  });

  it('is remembered when the listing is archived', async () => {
    const id = await saidToExist();
    await db.listing.update({ where: { id }, data: { pushLeasedUntil: null } });
    await act(id, 'archive');
    at(13 * MINUTE);
    expect(await run(id)).toBeInstanceOf(RetryLater);
    at(24 * MINUTE);
    expect(await run(id)).toBeInstanceOf(RetryLater);
    expect((await row(id)).marketplaceStatus).toBe('PENDING');
    at(26 * HOUR);
    expect(await run(id)).toBeInstanceOf(UnrecoverableError);
    expect(await row(id)).toMatchObject({
      marketplaceStatus: 'FAILED',
      marketplaceError: expect.stringMatching(/check at the marketplace/i),
    });
    await act(id, 'sync');
    expect((await row(id)).isSaidToExist).toBe(true);
    await isLate('LAZADA', false);
    at(27 * HOUR);
    await worker.runAllJobs();
    expect((await items('LAZADA')).map(([, { onSale }]) => onSale)).toEqual([false]);
    expect(await row(id)).toMatchObject({ marketplaceStatus: 'SYNCED', isSaidToExist: false });
  });
});

describe.each(MARKETPLACES)('two items for one listing, on %s', (channel) => {
  const live = async () => {
    const id = await published(grid({ channel }));
    await worker.runAllJobs();
    expect((await row(id)).status).toBe('LIVE');
    return id;
  };
  const onSale = async () =>
    (await items(channel)).filter(([, item]) => item.onSale).map(([itemId]) => itemId);
  const warnings = () => {
    const warn = vi.spyOn(Logger.prototype, 'warn');
    return () => warn.mock.calls.filter(([text]) => /2 items/.test(String(text))).length;
  };

  it('are both taken off sale when it is archived', async () => {
    const id = await live();
    await change(channel, (await row(id)).externalItemId!, { copy: true });
    expect(await onSale()).toHaveLength(2);
    const logged = warnings();
    await act(id, 'archive');
    await worker.runAllJobs();
    expect(await onSale()).toEqual([]);
    expect(await row(id)).toMatchObject({
      marketplaceStatus: 'SYNCED',
      marketplaceError: expect.stringContaining('2 items'),
    });
    expect(logged()).toBe(1);
  });

  it('are both tried, also if the first one stays on sale', async () => {
    const id = await live();
    await change(channel, (await row(id)).externalItemId!, { copy: true });
    await act(id, 'archive');
    await answers(channel, 'fail');
    expect(await run(id)).toBeInstanceOf(RetryLater);
    expect(await onSale()).toHaveLength(1);
    const { calls } = await mocks.marketplaceState(nameOf(channel));
    const path = channel === 'SHOPEE' ? 'unlist_item' : 'deactivate';
    expect(calls.filter((call) => call.endsWith(path))).toHaveLength(2);
  });

  it('are both tried again if one of them stays on sale', async () => {
    const id = await live();
    await change(channel, (await row(id)).externalItemId!, { copy: true });
    await act(id, 'archive');
    // The first of them and the lookup, and then the second.
    await answers(channel, ...Array<string>(channel === 'SHOPEE' ? 5 : 2).fill('success'), 'fail');
    const logged = warnings();
    expect(await run(id)).toBeInstanceOf(RetryLater);
    expect(await onSale()).toHaveLength(1);
    expect((await row(id)).marketplaceStatus).toBe('PENDING');
    const count = logged();
    at(61_000);
    const loggedAgain = warnings();
    await worker.runAllJobs();
    expect(await onSale()).toEqual([]);
    expect(count + loggedAgain()).toBe(1);
  });

  it('do not keep the known one on sale while the search for others fails', async () => {
    const id = await live();
    const { externalItemId } = await row(id);
    const copyId = await change(channel, externalItemId!, { copy: true });
    await act(id, 'archive');
    vi.spyOn(adapterOf(channel), 'findListing').mockRejectedValueOnce(
      new MarketplaceError('search', 'HTTP 500'),
    );
    expect(await run(id)).toBeInstanceOf(RetryLater);
    expect(await onSale()).toEqual([copyId]);
    expect((await row(id)).marketplaceStatus).toBe('PENDING');
    at(61_000);
    await worker.runAllJobs();
    expect(await onSale()).toEqual([]);
    expect((await row(id)).marketplaceStatus).toBe('SYNCED');
  });

  it('are left as they are while our own is not on sale', async () => {
    const id = await live();
    const { externalItemId, version } = await row(id);
    const copyId = await change(channel, externalItemId!, { copy: true });
    await change(channel, externalItemId!, { status: channel === 'SHOPEE' ? 'BANNED' : 'Suspended' });
    await listings.put(id, version, grid({ channel, title: 'New' }));
    await worker.runAllJobs();
    expect(await onSale()).toEqual([copyId]);
    const { marketplaceError } = await row(id);
    expect(marketplaceError).toContain('2 items');
    expect(marketplaceError).toContain(`${externalItemId} is blocked`);
    expect(marketplaceError).not.toContain('Only');
  });

  it('leave the most complete one on sale when it goes live', async () => {
    const id = await lostAnswer(channel);
    await isLate(channel, false);
    const [[itemId, item]] = (await items(channel)) as [[string, Item]];
    const copyId = await change(channel, itemId, { copy: true });
    // Shopee's items have no SKUs yet, so there the one on sale is taken.
    if (channel === 'LAZADA') await change(channel, copyId, { skus: [item.skus[0]!.sku] });
    else await change(channel, copyId, { status: 'NORMAL' });
    at(61_000);
    await worker.runAllJobs();
    const listing = await row(id);
    expect(listing).toMatchObject({
      status: 'LIVE',
      marketplaceStatus: 'SYNCED',
      marketplaceError: expect.stringContaining('2 items'),
    });
    expect(await onSale()).toEqual([listing.externalItemId]);
    expect(listing.externalItemId).toBe(channel === 'LAZADA' ? itemId : copyId);
  });
});

describe.each(MARKETPLACES)('an item that was deleted by hand, on %s', (channel) => {
  it('counts as off sale', async () => {
    const id = await published(grid({ channel }));
    await worker.runAllJobs();
    await change(channel, (await row(id)).externalItemId!, { remove: true });
    await act(id, 'archive');
    await run(id);
    at(11 * MINUTE);
    await worker.runAllJobs();
    expect(await row(id)).toMatchObject({ marketplaceStatus: 'SYNCED', marketplaceError: null });
  });
});
