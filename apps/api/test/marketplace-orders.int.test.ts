import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Marketplace } from '../src/channels/channel-adapter.js';
import { ChannelAdapters } from '../src/channels/channels.module.js';
import { MarketplacePoller } from '../src/channels/poller.js';
import { Clock } from '../src/clock.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { OrderIntakeService } from '../src/orders/order-intake.service.js';
import { RetryLater } from '../src/outbox/handlers.js';
import { OutboxService } from '../src/outbox/outbox.service.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { seed } from '../src/seed.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { freeHostPort } from './helpers/host-port.js';
import { type MarketplaceName, startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

const PRODUCT_CODE = 'A-0047-ES-AU-MQ-T-K7-3D/60D-5GB';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BUYER = 'aina@example.com';
const catalogue: unknown = JSON.parse(
  readFileSync(new URL('../../../data/provider-products.json', import.meta.url), 'utf8'),
);

interface Kit {
  channel: Marketplace;
  name: MarketplaceName;
  sku: string;
  sign: (body: string) => string;
  /** The push of an order, as the marketplace writes it. */
  orderPush: (id: string) => object;
  unknownPush: object;
  malformedPush: object;
}

const hmac = (key: string, base: string) => createHmac('sha256', key).update(base).digest('hex');
const KITS: Kit[] = [
  {
    channel: 'SHOPEE',
    name: 'shopee',
    sku: `SHP-${PRODUCT_CODE}`,
    sign: (body) =>
      hmac(process.env.SHOPEE_PARTNER_KEY!, `${process.env.SHOPEE_PUSH_URL}|${body}`),
    orderPush: (id) => ({
      data: { items: [], ordersn: id, status: 'READY_TO_SHIP', completed_scenario: '', update_time: 1 },
      shop_id: 14701711,
      code: 3,
      timestamp: 1660123127,
    }),
    unknownPush: { code: 5, data: { actions: [] }, timestamp: 1 },
    malformedPush: { code: 3, data: { ordersn: { $ne: '' } }, shop_id: 14701711, timestamp: 1 },
  },
  {
    channel: 'LAZADA',
    name: 'lazada',
    sku: `LZD-${PRODUCT_CODE}`,
    sign: (body) => hmac(process.env.LAZADA_APP_SECRET!, process.env.LAZADA_APP_KEY! + body),
    orderPush: (id) => ({
      seller_id: '1001',
      message_type: 0,
      data: {
        order_status: 'pending',
        trade_order_id: id,
        trade_order_line_id: '260422900298363',
        status_update_time: 1603698638,
      },
      timestamp: 1603766859530,
      site: 'lazada_my',
    }),
    unknownPush: { seller_id: '1001', message_type: 3, data: {}, timestamp: 1, site: 'lazada_my' },
    malformedPush: { seller_id: '1001', message_type: 0, data: { trade_order_id: null } },
  },
];

let testApp: TestApp;
let baseUrl: string;
let db: PrismaService;
let valkey: Redis;
let mocks: TestProviderMock;
let worker: TestWorker;
/** What the clock shows, as a distance from the real time. */
let shift: number;
let logs: Record<'log' | 'warn' | 'error', ReturnType<typeof vi.spyOn>>;

beforeAll(async () => {
  const port = await freeHostPort();
  baseUrl = `http://127.0.0.1:${port}`;
  // The API runs without a queue: pushes have to be taken all the same.
  testApp = await startTestApp({
    VALKEY_URL: 'redis://127.0.0.1:1',
    SHOPEE_PUSH_URL: `${baseUrl}/webhooks/shopee`,
    MARKETPLACE_TIMEOUT_MS: '250',
  });
  await testApp.app.listen(port, '127.0.0.1');
  expect((testApp.app.getHttpServer().address() as AddressInfo).port).toBe(port);
  process.env.VALKEY_URL = testApp.valkeyUrl;
  db = testApp.db;
  await seed(db, catalogue);
  valkey = new Redis(testApp.valkeyUrl);
  mocks = await startTestProvider({
    webhookUrl: `${baseUrl}/webhooks/provider`,
    webhookDelayMs: 1,
    shopee: { pushUrl: process.env.SHOPEE_PUSH_URL },
    lazada: { pushUrl: `${baseUrl}/webhooks/lazada` },
  });
});

afterAll(async () => {
  valkey?.disconnect();
  await mocks?.close();
  await testApp?.close();
  delete process.env.MARKETPLACE_TIMEOUT_MS;
});

const startWorker = async () => {
  const started = await startTestWorker();
  vi.spyOn(started.app.get(Clock), 'now').mockImplementation(async () => new Date(Date.now() + shift));
  started.handlers.registerHandler('finance.stale', async () => {});
  return started;
};

beforeEach(async () => {
  await mocks.reset();
  await db.$executeRaw`
    TRUNCATE "Order", "OutboxEvent", "InboundEvent", "IntegrationToken", "SyncCursor" CASCADE`;
  await valkey.flushdb();
  // A webhook could come at any time, which `runAllJobs` doesn't expect. See `withWebhooks`.
  await mocks.scenario('create', 'no_webhook', 1000);
  shift = 0;
  logs = {
    log: vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {}),
    warn: vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}),
    error: vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {}),
  };
  worker = await startWorker();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await worker?.close();
});

/** Lets the provider issue eSIMs, and runs jobs until `check` passes. */
async function withWebhooks(check: () => Promise<void>) {
  await mocks.clearScenarios();
  await vi.waitFor(
    async () => {
      await worker.runAllJobs();
      await check();
    },
    { timeout: 10_000 },
  );
  expect(await worker.failedJobs()).toEqual([]);
}
const logged = (level: keyof typeof logs): string[] => logs[level].mock.calls.map(([line]: unknown[]) => String(line));
const poller = () => worker.app.get(MarketplacePoller);

describe.each(KITS)('$channel', (kit) => {
  const { channel, name, sku, sign, orderPush } = kit;

  const create = (body: object = {}) =>
    mocks.marketplace(name, 'create', { items: [{ sku }], buyerEmail: BUYER, ...body });
  const change = (id: string, body: object) => mocks.marketplace(name, 'change', { id, ...body });
  const silent = (count = 1) => mocks.scenario(`${name}.push`, 'no_webhook', count);
  /** An order whose push is lost. */
  const createSilently = async (body: object = {}) => {
    await silent();
    return create(body);
  };
  const inbound = () => db.inboundEvent.findMany({ orderBy: { id: 'asc' } });
  const pushed = (count: number) =>
    vi.waitFor(async () => expect(await inbound()).toHaveLength(count), { timeout: 5000 });
  const runJobs = async () => {
    await worker.runAllJobs();
    expect(await worker.failedJobs()).toEqual([]);
  };
  const post = (body: string, signature: string | undefined = sign(body)) =>
    fetch(`${baseUrl}/webhooks/${name}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(signature !== undefined && { Authorization: signature }),
      },
      body,
    });
  const orders = () =>
    db.order.findMany({
      include: { items: { include: { units: true }, orderBy: { externalLineId: 'asc' } } },
    });
  const order = async () => {
    const all = await orders();
    expect(all).toHaveLength(1);
    return all[0]!;
  };
  const unitStatuses = async () =>
    (await db.esimUnit.findMany({ orderBy: { id: 'asc' } })).map(({ status }) => status);
  const cursor = (kind = 'ORDER') =>
    db.syncCursor.findUniqueOrThrow({ where: { source: `${channel}:${kind}` } });
  const fetches = async (kind = 'ORDER') =>
    (await db.outboxEvent.findMany({ where: { type: 'order.fetch' }, orderBy: { id: 'asc' } }))
      .map(({ entityId }) => entityId)
      .filter((id) => id.startsWith(`${channel}:${kind}:`));
  /** The first poll only sets the cursors. */
  const startPolling = async () => {
    await poller().runOnce();
    await db.outboxEvent.deleteMany();
  };
  /** Runs the fetch job of `id` by hand, so that its waiting shows. Returns what it threw. */
  const fetchJob = async (id: string) => {
    const event = await db.outboxEvent.create({
      data: { type: 'order.fetch', entityId: `${channel}:ORDER:${id}`, publishedAt: new Date() },
    });
    return () =>
      worker.handlers.handle('order.fetch', event.entityId, event.id).then(
        () => undefined,
        (error: Error) => error,
      );
  };

  describe('push', () => {
    it('leads to a stored order with its units, and buys them', async () => {
      const id = await create({ items: [{ sku, quantity: 2, price: '17.28' }] });
      await pushed(1);
      await runJobs();
      expect(await order()).toMatchObject({
        channel,
        externalOrderId: id,
        buyerName: 'Aina Rahman',
        paidAt: expect.any(Date),
      });
      const items = (await order()).items;
      expect(items.flatMap((item) => item.units)).toHaveLength(2);
      expect(items.map((item) => item.unitPriceMyr.toFixed(2))).toContain('17.28');
      expect((await order()).grossMyr.toFixed(2)).toBe('34.56');
      expect(await mocks.orders()).toHaveLength(2);
      expect((await inbound())[0]).toMatchObject({ source: channel, error: null });
      expect((await inbound())[0]!.processedAt).not.toBeNull();
    });

    it('is only stored at first, with the queue down and without asking the marketplace', async () => {
      const id = await create();
      await pushed(1);
      const [event] = await inbound();
      expect(await db.outboxEvent.findMany()).toMatchObject([
        { type: 'inbound.received', entityId: event!.id },
      ]);
      await vi.waitFor(async () =>
        expect((await mocks.marketplaceState(name)).pushes).toEqual([{ status: 200, body: '' }]),
      );
      expect((await mocks.marketplaceState(name)).calls).toEqual([]);
      expect(JSON.stringify(event!.payload)).toContain(id);
    });

    it('stores the event and its job together, or neither', async () => {
      const add = vi.spyOn(testApp.app.get(OutboxService), 'add');
      add.mockRejectedValueOnce(new Error('crash'));
      const body = JSON.stringify(orderPush('ORDER1'));
      expect((await post(body)).status).toBe(500);
      expect(await inbound()).toEqual([]);
      expect((await post(body)).status).toBe(200);
      expect(await inbound()).toHaveLength(1);
    });

    it('refuses a missing, malformed or wrong signature, and stores nothing', async () => {
      const body = JSON.stringify(orderPush('ORDER1'));
      const wrong = [
        '',
        'x',
        sign(body).slice(1),
        'z'.repeat(64),
        sign(`${body} `),
        hmac('another-key', body),
        `Bearer ${sign(body)}`,
      ];
      const replies = await Promise.all([
        fetch(`${baseUrl}/webhooks/${name}`, { method: 'POST', body }),
        fetch(`${baseUrl}/webhooks/${name}`, { method: 'POST' }),
        ...wrong.map((signature) => post(body, signature)),
        // Not even JSON: the signature is checked first.
        post('{', sign(body)),
      ]);
      expect(replies.map(({ status }) => status)).toEqual(Array(replies.length).fill(401));
      expect(await replies[0]!.json()).toEqual({ code: 'UNAUTHORIZED', message: expect.any(String) });
      expect(await inbound()).toEqual([]);
      expect(await db.outboxEvent.count()).toBe(0);
    });

    it('refuses more than 100 KB', async () => {
      const body = JSON.stringify({ ...orderPush('ORDER1'), filler: 'x'.repeat(101 * 1024) });
      expect((await post(body)).status).toBe(413);
      expect(await inbound()).toEqual([]);
    });

    it.each([
      ['text that is not JSON', '{"code":', 'MALFORMED'],
      ['a list', '[]', 'MALFORMED'],
      ['an order push without an order', JSON.stringify(kit.malformedPush), 'MALFORMED'],
      ['a push about something else', JSON.stringify(kit.unknownPush), 'UNKNOWN_EVENT_TYPE'],
    ])('ends %s for good', async (_, body, error) => {
      expect((await post(body)).status).toBe(200);
      expect((await post(body)).status).toBe(200);
      await runJobs();
      expect(await inbound()).toMatchObject([{ error, processedAt: expect.any(Date) }]);
      expect(await fetches()).toEqual([]);
      await db.inboundEvent.updateMany({ data: { createdAt: new Date(Date.now() - HOUR) } });
      expect(await worker.app.get(Sweeper).runOnce()).toMatchObject({ 'inbound-events': 0 });
    });

    it('sent twice is stored once, and makes one order', async () => {
      await mocks.scenario(`${name}.push`, 'duplicate_webhook');
      await create();
      await vi.waitFor(async () =>
        expect((await mocks.marketplaceState(name)).pushes).toHaveLength(2),
      );
      expect(await inbound()).toHaveLength(1);
      await runJobs();
      expect(await order()).toBeTruthy();
      expect(await db.esimPurchase.count()).toBe(1);
    });

    it('and a poll at once make one order', async () => {
      await startPolling();
      await create();
      await pushed(1);
      await poller().runOnce();
      await runJobs();
      // Whichever came first, both named the order.
      expect(await fetches()).toHaveLength(2);
      expect(await order()).toBeTruthy();
      expect(await db.esimPurchase.count()).toBe(1);
    });
  });

  describe('payment', () => {
    it('waits for an unpaid order, and buys once it is paid', async () => {
      const id = await create({ state: 'unpaid' });
      await pushed(1);
      await runJobs();
      expect(await order()).toMatchObject({ status: 'PENDING_PAYMENT', paidAt: null });
      expect(await db.esimPurchase.count()).toBe(0);

      await change(id, { state: 'paid', updatedAt: Math.floor(Date.now() / 1000) + 1 });
      await pushed(2);
      await runJobs();
      expect((await order()).paidAt).not.toBeNull();
      expect(await db.esimPurchase.count()).toBe(1);
    });

    it('buys nothing while a cancellation is open, and does not undo a paid order', async () => {
      const id = await create({ state: 'cancelling' });
      const run = await fetchJob(id);
      expect(await run()).toBeUndefined();
      expect(await db.esimPurchase.count()).toBe(0);

      await change(id, { state: 'paid' });
      expect(await run()).toBeUndefined();
      const paid = await order();
      expect(paid.paidAt).not.toBeNull();
      await change(id, { state: 'cancelling' });
      expect(await run()).toBeUndefined();
      expect(await order()).toEqual(paid);
    });

    it('buys nothing when the order is cancelled before the purchase runs', async () => {
      const id = await create();
      const run = await fetchJob(id);
      expect(await run()).toBeUndefined();
      await change(id, { state: 'cancelled' });
      expect(await run()).toBeUndefined();
      await runJobs();
      expect(await mocks.orders()).toHaveLength(0);
      expect(await unitStatuses()).toEqual(['CANCELLED']);
    });

    it('hides the QR code when the order is cancelled after delivery', async () => {
      const id = await create({ state: 'unpaid' });
      const run = await fetchJob(id);
      await run();
      // Shopee never tells it, so staff fill it in.
      await db.order.updateMany({ data: { buyerEmail: BUYER } });
      await change(id, { state: 'paid' });
      await run();
      await withWebhooks(async () => expect(await mocks.mails()).toHaveLength(1));
      const token = /\/order\/([\w-]{43})/.exec((await mocks.mails())[0]!.text)![1]!;
      const page = async () =>
        (await request(testApp.app.getHttpServer()).get(`/v1/order-page/${token}`).expect(200)).body;
      expect(JSON.stringify(await page())).toContain('LPA:1$');

      await change(id, { state: 'cancelled' });
      await run();
      expect(JSON.stringify(await page())).not.toContain('LPA:1$');
      expect((await order()).attentionReason).toContain('CANCELLED_AFTER_PURCHASE');
    });

    it('treats an unknown status as an error, never as paid', async () => {
      const run = await fetchJob(await create({ state: 'brand_new_status' }));
      const error = await run();
      expect(error).toBeInstanceOf(RetryLater);
      expect(error!.message).toContain('unknown');
      expect(await orders()).toEqual([]);
    });

    it('takes in nothing in another currency, and says so', async () => {
      const id = await create({ currency: 'SGD' });
      const run = await fetchJob(id);
      expect(await run()).toBeUndefined();
      expect(await orders()).toEqual([]);
      expect(logged('error')).toEqual([expect.stringContaining('the currency is not MYR')]);
    });

    it('flags an order whose buyer has only a masked address', async () => {
      await create({ buyerEmail: 'a***a@example.com', buyerName: 'A***a' });
      await pushed(1);
      await withWebhooks(async () =>
        expect((await order()).attentionReason).toBe('NO_BUYER_EMAIL'),
      );
      expect(await order()).toMatchObject({ buyerEmail: null, buyerName: null });
      expect(await mocks.mails()).toEqual([]);
    });

    it('keeps an unknown SKU for staff', async () => {
      const run = await fetchJob(await create({ items: [{ sku: 'NOT-OURS', price: '10.00' }] }));
      await run();
      expect(await order()).toMatchObject({ attentionReason: 'UNKNOWN_SKU' });
      expect(await db.esimPurchase.count()).toBe(0);
    });
  });

  describe('fetching', () => {
    it('gets through an outage of an hour', async () => {
      const id = await create();
      await mocks.scenario(`${name}.orders`, 'fail', 1000);
      const run = await fetchJob(id);
      const delays: number[] = [];
      const wait = async (): Promise<void> => {
        if (shift >= HOUR) return;
        const error = await run();
        expect(error).toBeInstanceOf(RetryLater);
        delays.push((error as RetryLater).delayMs);
        shift += (error as RetryLater).delayMs;
        return wait();
      };
      await wait();
      // Growing, and few.
      expect(delays).toEqual([...delays].sort((a, b) => a - b));
      expect(delays.length).toBeLessThan(12);
      expect(await orders()).toEqual([]);

      await mocks.clearScenarios();
      expect(await run()).toBeUndefined();
      expect(await order()).toMatchObject({ externalOrderId: id });
      expect(logged('error')).toEqual([]);
    });

    it('gives up after 24 hours, as a failed job', async () => {
      await mocks.scenario(`${name}.orders`, 'fail', 10);
      const run = await fetchJob(await create());
      shift = DAY - MINUTE;
      expect(await run()).toBeInstanceOf(RetryLater);
      shift = DAY + MINUTE;
      const error = await run();
      expect(error).toBeInstanceOf(UnrecoverableError);
      expect(error!.message).toContain('given up after 24 hours');
    });

    it.each(['rate_limited', 'timeout_after_accept'])('tries again after %s', async (behaviour) => {
      await mocks.scenario(`${name}.orders`, behaviour);
      const run = await fetchJob(await create());
      expect(await run()).toBeInstanceOf(RetryLater);
      expect(await run()).toBeUndefined();
      expect(await order()).toBeTruthy();
    });

    it('ends quietly when the marketplace does not know the order', async () => {
      const run = await fetchJob('260000000000001');
      expect(await run()).toBeInstanceOf(RetryLater);
      shift = 6 * MINUTE;
      expect(await run()).toBeUndefined();
      expect(logged('error')).toEqual([]);
      expect(await orders()).toEqual([]);
    });

    it('waits for the database too, without quoting it in the log', async () => {
      const run = await fetchJob(await create());
      const intake = vi.spyOn(worker.app.get(OrderIntakeService), 'upsert');
      const cause = { kind: 'postgres', originalCode: '23505' };
      const error = new Error('Key (buyerName)=(Aina Rahman) already exists');
      intake.mockRejectedValueOnce(Object.assign(error, { meta: { driverAdapterError: { cause } } }));
      expect((await run())!.message).toBe('database error 23505');
      expect(logged('warn').join()).not.toContain('Aina');
      expect(await run()).toBeUndefined();
    });

    it('logs calls by name, code and duration only', async () => {
      const run = await fetchJob(await create());
      await run();
      const lines = logged('log').filter((line) => / ms$/.test(line));
      expect(lines.length).toBeGreaterThan(1);
      lines.forEach((line) => expect(line).toMatch(/^[\w/]+ [\w.-]+ \d+ ms$/));
      const all = JSON.stringify(Object.values(logs).flatMap((spy) => spy.mock.calls));
      expect(all).not.toContain(BUYER);
      expect(all).not.toContain('Aina');
      expect(all).not.toMatch(/\.access\.|\.refresh\.|refresh-token|sign=/);
    });
  });

  describe('polling', () => {
    it('starts now, and finds an order whose push never came', async () => {
      await poller().runOnce();
      expect(Math.abs((await cursor()).lastPolledAt.getTime() - Date.now())).toBeLessThan(10_000);
      const id = await createSilently();
      await poller().runOnce();
      expect(await fetches()).toEqual([`${channel}:ORDER:${id}`]);
      expect(await inbound()).toEqual([]);
      await runJobs();
      expect(await order()).toMatchObject({ externalOrderId: id });
      expect(await db.esimPurchase.count()).toBe(1);
    });

    it('reads the last 15 minutes again each time', async () => {
      const list = vi.spyOn(worker.app.get(ChannelAdapters).of(channel), 'listOrdersSince');
      await poller().runOnce();
      const first = (await cursor()).lastPolledAt;
      shift = 5 * MINUTE;
      await poller().runOnce();
      const second = (await cursor()).lastPolledAt;
      const [from, to] = list.mock.calls[1]!;
      expect(first.getTime() - from.getTime()).toBe(15 * MINUTE);
      expect(to).toEqual(second);
      expect(second.getTime()).toBeGreaterThan(first.getTime());
      expect((await cursor()).leasedUntil).toBeNull();
    });

    it('moves the cursor only after success', async () => {
      await startPolling();
      const before = await cursor();
      const id = await createSilently();
      await mocks.scenario(`${name}.orders`, 'fail');
      shift = 5 * MINUTE;
      await poller().runOnce();
      expect((await cursor()).lastPolledAt).toEqual(before.lastPolledAt);
      expect(await fetches()).toEqual([]);
      expect(logged('error')).toEqual([
        expect.stringMatching(new RegExp(`^Polling ${channel}:ORDER failed: .*HTTP 500$`)),
      ]);
      await poller().runOnce();
      expect(await fetches()).toEqual([`${channel}:ORDER:${id}`]);
    });

    it('keeps cursor and orders together when saving fails', async () => {
      await startPolling();
      const before = await cursor();
      await createSilently();
      vi.spyOn(worker.app.get(OutboxService), 'add').mockRejectedValueOnce(new Error('crash'));
      await poller().runOnce();
      expect((await cursor()).lastPolledAt).toEqual(before.lastPolledAt);
      await poller().runOnce();
      expect(await fetches()).toHaveLength(1);
    });

    it('reads every page, and loses nothing when it fails halfway', async () => {
      await startPolling();
      await silent(101);
      const ids = await Promise.all(Array.from({ length: 101 }, () => create()));
      await mocks.scenario(`${name}.orders`, 'success');
      await mocks.scenario(`${name}.orders`, 'fail');
      await poller().runOnce();
      expect(await fetches()).toEqual([]);

      await poller().runOnce();
      expect((await fetches()).sort()).toEqual(ids.map((id) => `${channel}:ORDER:${id}`).sort());
    });

    it('saves any number of orders with the same number of statements', async () => {
      await startPolling();
      await createSilently();
      const one = await countQueries(() => poller().runOnce());
      await silent(49);
      await Promise.all(Array.from({ length: 49 }, () => create()));
      const fifty = await countQueries(() => poller().runOnce());
      expect((await fetches()).length).toBe(51);
      expect(fifty.count).toBe(one.count);
    });

    it('catches up day by day after a long outage', async () => {
      await startPolling();
      const start = (await cursor()).lastPolledAt.getTime();
      const list = vi.spyOn(worker.app.get(ChannelAdapters).of(channel), 'listOrdersSince');
      shift = 2.5 * DAY;
      expect(await poller().runOnce()).toBe(true);
      expect(await poller().runOnce()).toBe(true);
      expect(await poller().runOnce()).toBe(false);
      const windows = list.mock.calls.map(([from, to]) => [
        from.getTime() - start,
        to.getTime() - start,
      ]);
      expect(windows.slice(0, 2)).toEqual([
        [-15 * MINUTE, DAY],
        [DAY - 15 * MINUTE, 2 * DAY],
      ]);
      expect(windows[2]![0]).toBe(2 * DAY - 15 * MINUTE);
      expect(Math.abs(windows[2]![1]! - shift)).toBeLessThan(MINUTE);
    });

    it('lets one worker at a time poll', async () => {
      await startPolling();
      const id = await createSilently();
      const other = await startWorker();
      try {
        const adapter = worker.app.get(ChannelAdapters).of(channel);
        const list = vi.spyOn(other.app.get(ChannelAdapters).of(channel), 'listOrdersSince');
        // The second worker's whole run falls inside the first one's.
        vi.spyOn(adapter, 'listOrdersSince').mockImplementationOnce(async () => {
          await other.app.get(MarketplacePoller).runOnce();
          return [id];
        });
        await poller().runOnce();
        expect(list).not.toHaveBeenCalled();
        expect(await fetches()).toEqual([`${channel}:ORDER:${id}`]);
      } finally {
        await other.close();
      }
    });

    it('drops the result of a worker that lost its turn, and takes over a dead one', async () => {
      await startPolling();
      const id = await createSilently();
      const { lastPolledAt } = await cursor();
      const adapter = worker.app.get(ChannelAdapters).of(channel);
      const list = vi.spyOn(adapter, 'listOrdersSince').mockImplementationOnce(async () => {
        await db.syncCursor.updateMany({ data: { leasedUntil: new Date(Date.now() + HOUR) } });
        return ['LATE'];
      });
      await poller().runOnce();
      expect(await fetches()).toEqual([]);
      expect((await cursor()).lastPolledAt).toEqual(lastPolledAt);

      await poller().runOnce();
      expect(list).toHaveBeenCalledTimes(1);
      shift = HOUR + MINUTE;
      await poller().runOnce();
      expect(await fetches()).toEqual([`${channel}:ORDER:${id}`]);
    });

    it('goes on with the other sources when one fails', async () => {
      await startPolling();
      await silent(2);
      const orderId = await create();
      const refundId = await mocks.marketplace(name, 'refund', { orderId });
      await mocks.scenario(`${name}.orders`, 'fail');
      await poller().runOnce();
      expect(await fetches('ORDER')).toEqual([]);
      expect(await fetches('REFUND')).toEqual([`${channel}:REFUND:${refundId}`]);
    });
  });

  it('stores and queues refunds, which nothing handles yet', async () => {
    const orderId = await create();
    const refundId = await mocks.marketplace(name, 'refund', { orderId });
    await pushed(2);
    await runJobs();
    expect(await fetches('REFUND')).toEqual([`${channel}:REFUND:${refundId}`]);
    expect(logged('log')).toContain(
      `Refunds are not handled yet: ${channel}:REFUND:${refundId}`,
    );
    expect(await db.refund.count()).toBe(0);
  });

  it('confirms a fulfilled order, but not one of the website', async () => {
    const id = await create();
    await (await fetchJob(id))();
    const confirm = vi
      .spyOn(worker.app.get(ChannelAdapters).of(channel), 'confirmFulfilment')
      .mockResolvedValue();
    const event = { type: 'order.fulfilled' as const, publishedAt: new Date() };
    const { id: orderId } = await order();
    const { id: eventId } = await db.outboxEvent.create({ data: { ...event, entityId: orderId } });
    await worker.handlers.handle('order.fulfilled', orderId, eventId);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(id);

    confirm.mockRejectedValueOnce(new Error('HTTP 500'));
    await expect(
      worker.handlers.handle('order.fulfilled', orderId, eventId),
    ).rejects.toBeInstanceOf(RetryLater);

    await db.order.updateMany({ data: { channel: 'WEBSITE' } });
    await worker.handlers.handle('order.fulfilled', orderId, eventId);
    expect(confirm).toHaveBeenCalledTimes(2);
  });
});

describe('Shopee orders', () => {
  const create = (body: object) =>
    mocks.marketplace('shopee', 'create', { items: [{ sku: KITS[0]!.sku }], ...body });
  const fetchOrder = (id: string) => worker.app.get(ChannelAdapters).of('SHOPEE').fetchOrder(id);

  it.each([
    ['UNPAID', 'UNPAID'],
    ['PENDING', 'UNPAID'],
    ['IN_CANCEL', 'UNPAID'],
    ['CANCELLED', 'CANCELLED'],
    ['READY_TO_SHIP', 'PAID'],
    ['PROCESSED', 'PAID'],
    ['RETRY_SHIP', 'PAID'],
    ['SHIPPED', 'PAID'],
    ['TO_CONFIRM_RECEIVE', 'PAID'],
    ['TO_RETURN', 'PAID'],
    ['COMPLETED', 'PAID'],
  ])('reads status %s as %s', async (state, expected) => {
    expect((await fetchOrder(await create({ state }))).paymentState).toBe(expected);
  });

  it('waits for the money of an order that ships before it is paid', async () => {
    const id = await create({ state: 'READY_TO_SHIP', extra: { pay_time: null } });
    expect(await fetchOrder(id)).toMatchObject({ paymentState: 'UNPAID', paidAt: null });
  });

  it('gives each variation of one item its own line', async () => {
    const { listings } = await mocks.marketplaceState('shopee');
    const [first] = listings;
    const same = listings.filter(({ itemId }) => itemId === first!.itemId).slice(0, 2);
    const id = await create({ items: same.map(({ sku }) => ({ sku })) });
    const lines = (await fetchOrder(id)).items.map((item) => item.externalLineId);
    expect(new Set(lines).size).toBe(2);
    expect((await fetchOrder(id)).items.map((item) => item.externalLineId)).toEqual(lines);
  });

  it('takes the price after the seller discount, and before a bundle deal', async () => {
    const { sku } = KITS[0]!;
    const id = await create({
      items: [
        { sku, extra: { model_original_price: 20, model_discounted_price: 17.28 } },
        {
          sku,
          extra: {
            model_original_price: 20,
            model_discounted_price: 0,
            promotion_type: 'bundle_deal',
            line_item_id: 77,
          },
        },
      ],
    });
    const { items } = await fetchOrder(id);
    expect(items.map((item) => item.unitPriceMyr.toFixed(2))).toEqual(['17.28', '20.00']);
  });

  it('ignores a push for another shop', async () => {
    const adapter = worker.app.get(ChannelAdapters).of('SHOPEE');
    const push = KITS[0]!.orderPush('ORDER1');
    expect(adapter.parsePush(push)).toMatchObject({ kind: 'ORDER', externalId: 'ORDER1' });
    expect(adapter.parsePush({ ...push, shop_id: 5 })).toMatchObject({ kind: 'IGNORED' });
  });
});

describe('Lazada orders', () => {
  const { sku } = KITS[1]!;
  const create = (body: object = {}) =>
    mocks.marketplace('lazada', 'create', { items: [{ sku }], ...body });
  const change = (id: string, body: object) => mocks.marketplace('lazada', 'change', { id, ...body });
  const fetchOrder = (id: string) => worker.app.get(ChannelAdapters).of('LAZADA').fetchOrder(id);
  const linesOf = async (id: string) => {
    const { orders } = await mocks.marketplaceState('lazada');
    return orders.find((order) => order.id === id)!.items.flatMap((item) => item.lines);
  };

  it.each([
    ['unpaid', 'UNPAID'],
    ['pending', 'PAID'],
    ['topack', 'PAID'],
    ['packed', 'PAID'],
    ['repacked', 'PAID'],
    ['ready_to_ship', 'PAID'],
    ['toship', 'PAID'],
    ['shipping', 'PAID'],
    ['shipped', 'PAID'],
    ['delivered', 'PAID'],
    ['returned', 'PAID'],
    ['canceled', 'CANCELLED'],
  ])('reads status %s as %s', async (state, expected) => {
    expect((await fetchOrder(await create({ state }))).paymentState).toBe(expected);
  });

  it('makes two units of one SKU two items of quantity 1', async () => {
    const id = await create({ items: [{ sku, quantity: 2 }] });
    const { items } = await fetchOrder(id);
    const lines = (await linesOf(id)).map((line) => line.id);
    expect(items.map(({ externalLineId, quantity }) => [externalLineId, quantity])).toEqual([
      [lines[0], 1],
      [lines[1], 1],
    ]);
  });

  it('leaves out a cancelled item, and buys only the other', async () => {
    const id = await create({ items: [{ sku, quantity: 2 }], state: 'unpaid' });
    const [first, second] = await linesOf(id);
    await change(id, { state: 'paid' });
    await change(id, { lineId: first!.id, state: 'cancelled' });
    const order = await fetchOrder(id);
    expect(order.paymentState).toBe('PAID');
    expect(order.items.map((item) => item.externalLineId)).toEqual([second!.id]);
    await worker.app.get(OrderIntakeService).upsert(order);
    expect(await db.esimPurchase.count()).toBe(1);
  });

  it('waits while any item is unpaid', async () => {
    const id = await create({ items: [{ sku, quantity: 2 }] });
    const [first] = await linesOf(id);
    await change(id, { lineId: first!.id, state: 'unpaid' });
    expect((await fetchOrder(id)).paymentState).toBe('UNPAID');
  });

  it.each([
    ['a presale balance is open', { items: [{ sku, extra: { stage_pay_status: 'unpaid final payment' } }] }],
    ['the seller agreed to cancel', { items: [{ sku, extra: { is_cancel_pending: 'true' } }] }],
    [
      'cash is paid on delivery',
      { items: [{ sku, extra: { payment_time: null } }], extra: { payment_method: 'COD' } },
    ],
  ])('waits while %s', async (_, body) => {
    expect((await fetchOrder(await create(body))).paymentState).toBe('UNPAID');
  });

  it('takes the price after what the seller gives, but not what Lazada gives', async () => {
    const extra = { voucher_seller: '1.50', voucher_seller_lpi: 0.5, voucher_platform: '3.00' };
    const id = await create({ items: [{ sku, price: '17.28', extra }] });
    expect((await fetchOrder(id)).items[0]!.unitPriceMyr.toFixed(2)).toBe('15.28');
  });

  it('finds every order of a page that changes in one second', async () => {
    await mocks.scenario('lazada.push', 'no_webhook', 250);
    const ids = await Promise.all(Array.from({ length: 230 }, () => create()));
    const updatedAt = Math.floor(Date.now() / 1000);
    await Promise.all(ids.slice(0, 20).map((id) => change(id, { updatedAt: updatedAt - 9 })));
    await mocks.scenario('lazada.push', 'no_webhook', 250);
    await Promise.all(ids.slice(20).map((id) => change(id, { updatedAt })));
    const adapter = worker.app.get(ChannelAdapters).of('LAZADA');
    const found = await adapter.listOrdersSince(
      new Date((updatedAt - 9) * 1000),
      new Date(updatedAt * 1000),
    );
    expect(found.sort()).toEqual(ids.sort());
  });
});
