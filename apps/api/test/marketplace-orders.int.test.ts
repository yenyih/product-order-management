import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Marketplace } from '../src/channels/channel-adapter.js';
import { ChannelAdapters } from '../src/channels/channels.module.js';
import { MarketplaceFetches } from '../src/channels/marketplace-fetches.js';
import { MarketplacePoller, POLL_SOURCES } from '../src/channels/poller.js';
import { Clock } from '../src/clock.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { FinanceHandler } from '../src/finance/finance.handler.js';
import { DeliveryService } from '../src/fulfilment/delivery.service.js';
import { OrderPageLinks } from '../src/fulfilment/page-links.js';
import { OrderIntakeService } from '../src/orders/order-intake.service.js';
import { RetryLater } from '../src/outbox/handlers.js';
import { OutboxService } from '../src/outbox/outbox.service.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { freeHostPort } from './helpers/host-port.js';
import { type MarketplaceName, startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { seedDatabase } from './helpers/seed.js';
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
  await seedDatabase(catalogue);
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
  const started = await startTestWorker({ without: [FinanceHandler] });
  vi.spyOn(started.app.get(Clock), 'now').mockImplementation(async () => new Date(Date.now() + shift));
  started.handlers.registerHandler('finance.stale', async () => {});
  return started;
};

beforeEach(async () => {
  await mocks.reset();
  await db.$executeRaw`
    TRUNCATE "Order", "OutboxEvent", "InboundEvent", "IntegrationToken", "SyncCursor",
      "MarketplaceFetch" CASCADE`;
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
/** Polls every source once, as the worker's timers do. True if any has more to catch up on. */
/** `shift` also moves the clock that tells how long something took. */
const passTime = () =>
  vi.spyOn(worker.app.get(Clock), 'monotonic').mockImplementation(() => performance.now() + shift);
const pollAll = async (by = worker) => {
  const poller = by.app.get(MarketplacePoller);
  return (await Promise.all(POLL_SOURCES.map((source) => poller.poll(source)))).includes(true);
};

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
    await pollAll();
    await db.outboxEvent.deleteMany();
  };
  const fetchRow = (id: string, kind: 'ORDER' | 'REFUND' = 'ORDER') =>
    db.marketplaceFetch.findUnique({
      where: { channel_kind_externalId: { channel, kind, externalId: id } },
    });
  /** Asks for the order, as a push or a poll does. */
  const ask = (...ids: string[]) =>
    db.runInTransaction((tx) =>
      worker.app.get(MarketplaceFetches).request(tx, channel, 'ORDER', ids),
    );
  /** Runs one fetch job of `id` by hand, so that its waiting shows. Returns what it threw. */
  const runFetch = async (id: string, eventId?: string) => {
    const entityId = `${channel}:ORDER:${id}`;
    const newest = await db.outboxEvent.findFirstOrThrow({
      where: { type: 'order.fetch', entityId },
      orderBy: { id: 'desc' },
    });
    return worker.handlers.handle('order.fetch', entityId, eventId ?? newest.id).then(
      () => undefined,
      (error: Error) => error,
    );
  };
  /** Each run asks for the order again, unless an earlier request is still open. */
  const fetchJob = async (id: string) => async () => {
    if ((await fetchRow(id))?.status !== 'PENDING') await ask(id);
    await db.outboxEvent.updateMany({ data: { publishedAt: new Date() } });
    return runFetch(id);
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
        expect((await mocks.marketplaceState(name)).pushes).toEqual([{ id, status: 200, body: '' }]),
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
      await pollAll();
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
      expect(await fetchRow(id)).toMatchObject({ status: 'FAILED' });
    });

    it('flags an order whose buyer has only a masked address and no chat', async () => {
      await create({ buyerEmail: 'a***a@example.com', buyerName: 'A***a', buyerId: '' });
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
      expect(await run()).toBeInstanceOf(RetryLater);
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

    it('treats an unknown order as any other error, for 24 hours', async () => {
      const id = '260000000000001';
      const run = await fetchJob(id);
      expect(await run()).toBeInstanceOf(RetryLater);
      shift = DAY - MINUTE;
      expect(await run()).toBeInstanceOf(RetryLater);
      expect(logged('error')).toEqual([]);
      shift = DAY + MINUTE;
      expect(await run()).toBeInstanceOf(UnrecoverableError);
      expect(await fetchRow(id)).toMatchObject({ status: 'FAILED', attempts: 3 });
      expect(await orders()).toEqual([]);
    });

    it('is done once the order is stored, and asks no more', async () => {
      const id = await create();
      await pushed(1);
      await runJobs();
      expect(await fetchRow(id)).toMatchObject({ status: 'DONE', attempts: 1, lastError: null });
      const { calls } = await mocks.marketplaceState(name);
      expect(await runFetch(id)).toBeUndefined();
      expect((await mocks.marketplaceState(name)).calls).toEqual(calls);
    });

    it('does not lose a request that comes during a fetch', async () => {
      const id = await create({ state: 'unpaid' });
      await ask(id);
      const adapter = worker.app.get(ChannelAdapters).of(channel);
      const fetchOrder = adapter.fetchOrder.bind(adapter);
      vi.spyOn(adapter, 'fetchOrder').mockImplementationOnce(async (orderId) => {
        const before = await fetchOrder(orderId);
        await change(id, { state: 'paid' });
        await ask(id);
        return before;
      });
      expect(await runFetch(id)).toBeUndefined();
      expect((await order()).paidAt).toBeNull();
      expect(await fetchRow(id)).toMatchObject({ status: 'PENDING' });
      expect(await runFetch(id)).toBeUndefined();
      expect((await order()).paidAt).not.toBeNull();
      expect(await fetchRow(id)).toMatchObject({ status: 'DONE' });
    });

    it('comes back when its job is lost, but not next to a recent one', async () => {
      const [lost, done, failed] = await Promise.all([create(), create(), create()]);
      await db.outboxEvent.deleteMany();
      await ask(lost!, done!, failed!);
      await db.marketplaceFetch.updateMany({
        where: { externalId: done },
        data: { status: 'DONE' },
      });
      await db.marketplaceFetch.updateMany({
        where: { externalId: failed },
        data: { status: 'FAILED' },
      });
      await db.outboxEvent.updateMany({ data: { publishedAt: new Date() } });
      const sweep = async () => (await worker.app.get(Sweeper).runOnce())['marketplace-fetches'];
      shift = 9 * MINUTE;
      expect(await sweep()).toBe(0);
      shift = 11 * MINUTE;
      expect(await sweep()).toBe(1);
      expect((await fetches()).at(-1)).toBe(`${channel}:ORDER:${lost}`);
      // Published, so only its age keeps the next sweep from adding one more.
      await db.outboxEvent.updateMany({ data: { publishedAt: new Date() } });
      await db.$executeRaw`
        UPDATE "OutboxEvent" SET "createdAt" = now() + interval '5 minutes'
        WHERE id = (SELECT max(id::text)::uuid FROM "OutboxEvent")`;
      expect(await sweep()).toBe(0);
    });

    it('ends a job that fails while a newer one exists', async () => {
      const id = await create();
      await mocks.scenario(`${name}.orders`, 'fail', 10);
      await ask(id);
      const { id: older } = await db.outboxEvent.findFirstOrThrow({ where: { type: 'order.fetch' } });
      await ask(id);
      expect(await runFetch(id, older)).toBeUndefined();
      expect(await runFetch(id)).toBeInstanceOf(RetryLater);
      expect(await fetchRow(id)).toMatchObject({
        status: 'PENDING',
        attempts: 2,
        lastError: expect.stringContaining('HTTP 500'),
      });
    });

    it('starts again after it was given up, when a push or a poll names the order', async () => {
      const id = await create();
      await mocks.scenario(`${name}.orders`, 'fail', 10);
      const run = await fetchJob(id);
      await run();
      shift = DAY + MINUTE;
      await run();
      expect(await fetchRow(id)).toMatchObject({ status: 'FAILED' });
      expect(logged('error')).toEqual([expect.stringContaining('given up after 24 hours')]);
      // A job that is left over does nothing.
      expect(await runFetch(id)).toBeUndefined();
      expect(await orders()).toEqual([]);

      await ask(id);
      expect(await fetchRow(id)).toMatchObject({
        status: 'PENDING',
        attempts: 0,
        firstTriedAt: null,
        lastError: null,
      });
      await mocks.clearScenarios();
      expect(await run()).toBeUndefined();
      expect(await order()).toMatchObject({ externalOrderId: id });
    });

    it('is not given up when the order was named again during the last try', async () => {
      const id = await create();
      await mocks.scenario(`${name}.orders`, 'fail');
      const run = await fetchJob(id);
      await run();
      shift = DAY + MINUTE;
      const adapter = worker.app.get(ChannelAdapters).of(channel);
      vi.spyOn(adapter, 'fetchOrder').mockImplementationOnce(async () => {
        await ask(id);
        throw new Error('down');
      });
      expect(await run()).toBeUndefined();
      expect(await fetchRow(id)).toMatchObject({ status: 'PENDING' });
      expect(logged('error')).toEqual([]);
    });

    it('takes the same orders from many requests at once', async () => {
      const ids = Array.from({ length: 40 }, (_, index) => `ID${index}`);
      await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          ask(...(index % 2 ? ids : [...ids].reverse()), ids[0]!),
        ),
      );
      expect(await db.marketplaceFetch.count()).toBe(40);
      expect(await db.marketplaceFetch.count({ where: { status: 'PENDING' } })).toBe(40);
    });

    it('leaves out an order from before the start, and says so once', async () => {
      const id = await create();
      vi.stubEnv('MARKETPLACE_GO_LIVE_AT', new Date(Date.now() + HOUR).toISOString());
      const later = await startWorker();
      try {
        await ask(id);
        const { id: eventId } = await db.outboxEvent.findFirstOrThrow({
          where: { type: 'order.fetch' },
        });
        await later.handlers.handle('order.fetch', `${channel}:ORDER:${id}`, eventId);
      } finally {
        await later.close();
        vi.unstubAllEnvs();
      }
      expect(await orders()).toEqual([]);
      expect(await fetchRow(id)).toMatchObject({ status: 'DONE' });
      expect(logged('log').filter((line) => line.includes('MARKETPLACE_GO_LIVE_AT'))).toHaveLength(1);
    });

    it('keeps every digit of ids that a JavaScript number cannot hold', async () => {
      await mocks.scenario(`${name}.new_order`, 'large_ids');
      const id = await create({ items: [{ sku }, { sku }] });
      await pushed(1);
      await runJobs();
      const saved = await order();
      expect(saved.externalOrderId).toBe(id);
      const [sold] = (await mocks.marketplaceState(name)).orders;
      const lines = saved.items.map(({ externalLineId }) => externalLineId);
      expect(new Set(lines).size).toBe(2);
      const expected = sold!.items.map((item) =>
        channel === 'LAZADA' ? item.lines[0]!.id : `${item.itemId}-${item.skuId}-0-${item.itemId}`,
      );
      expect(lines).toEqual(expected.sort());
      expect(expected[0]).toMatch(/^90\d{14}/);
      // Also on the way back.
      await worker.app.get(ChannelAdapters).of(channel).confirmFulfilment(id);
      if (channel === 'LAZADA') {
        expect((await mocks.marketplaceState(name)).confirmed.sort()).toEqual(expected);
      }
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
      await pollAll();
      expect(Math.abs((await cursor()).lastPolledAt.getTime() - Date.now())).toBeLessThan(10_000);
      const id = await createSilently();
      await pollAll();
      expect(await fetches()).toEqual([`${channel}:ORDER:${id}`]);
      expect(await inbound()).toEqual([]);
      await runJobs();
      expect(await order()).toMatchObject({ externalOrderId: id });
      expect(await db.esimPurchase.count()).toBe(1);
    });

    it('reads the last 15 minutes again each time', async () => {
      const list = vi.spyOn(worker.app.get(ChannelAdapters).of(channel), 'listOrdersSince');
      await pollAll();
      const first = (await cursor()).lastPolledAt;
      shift = 5 * MINUTE;
      await pollAll();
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
      await pollAll();
      expect((await cursor()).lastPolledAt).toEqual(before.lastPolledAt);
      expect(await fetches()).toEqual([]);
      expect(logged('error')).toEqual([
        expect.stringMatching(new RegExp(`^Polling ${channel}:ORDER failed: .*HTTP 500$`)),
      ]);
      await pollAll();
      expect(await fetches()).toEqual([`${channel}:ORDER:${id}`]);
    });

    it('keeps cursor and orders together when saving fails', async () => {
      await startPolling();
      const before = await cursor();
      await createSilently();
      vi.spyOn(worker.app.get(OutboxService), 'add').mockRejectedValueOnce(new Error('crash'));
      await pollAll();
      expect((await cursor()).lastPolledAt).toEqual(before.lastPolledAt);
      await pollAll();
      expect(await fetches()).toHaveLength(1);
    });

    it('reads every page, and loses nothing when it fails halfway', async () => {
      await startPolling();
      await silent(101);
      const ids = await Promise.all(Array.from({ length: 101 }, () => create()));
      await mocks.scenario(`${name}.orders`, 'success');
      await mocks.scenario(`${name}.orders`, 'fail');
      await pollAll();
      expect(await fetches()).toEqual([]);

      await pollAll();
      expect((await fetches()).sort()).toEqual(ids.map((id) => `${channel}:ORDER:${id}`).sort());
    });

    it('saves any number of orders with the same number of statements', async () => {
      await startPolling();
      await createSilently();
      const one = await countQueries(() => pollAll());
      await silent(49);
      await Promise.all(Array.from({ length: 49 }, () => create()));
      const fifty = await countQueries(() => pollAll());
      expect((await fetches()).length).toBe(51);
      expect(fifty.count).toBe(one.count);
    });

    it('catches up day by day after a long outage', async () => {
      await startPolling();
      const start = (await cursor()).lastPolledAt.getTime();
      const list = vi.spyOn(worker.app.get(ChannelAdapters).of(channel), 'listOrdersSince');
      shift = 2.5 * DAY;
      expect(await pollAll()).toBe(true);
      expect(await pollAll()).toBe(true);
      expect(await pollAll()).toBe(false);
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
          await pollAll(other);
          return [id];
        });
        await pollAll();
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
      await pollAll();
      expect(await fetches()).toEqual([]);
      expect((await cursor()).lastPolledAt).toEqual(lastPolledAt);
      expect(logged('error')).toContainEqual(expect.stringContaining('took longer than its lease'));

      await pollAll();
      expect(list).toHaveBeenCalledTimes(1);
      shift = HOUR + MINUTE;
      await pollAll();
      expect(await fetches()).toEqual([`${channel}:ORDER:${id}`]);
    });

    it('goes on with the other sources when one fails', async () => {
      await startPolling();
      await silent(2);
      const orderId = await create();
      const refundId = await mocks.marketplace(name, 'refund', { orderId });
      await mocks.scenario(`${name}.orders`, 'fail');
      await pollAll();
      expect(await fetches('ORDER')).toEqual([]);
      expect(await fetches('REFUND')).toEqual([`${channel}:REFUND:${refundId}`]);
    });
  });

  describe('telling the marketplace', () => {
    /** An order whose only eSIM was delivered at the real time, however far `shift` is. */
    const delivered = async () => {
      const id = await create();
      await (await fetchJob(id))();
      await db.esimUnit.updateMany({ data: { status: 'DELIVERED' } });
      await db.order.updateMany({ data: { status: 'DELIVERED' } });
      const { id: orderId } = await order();
      await db.outboxEvent.deleteMany();
      await db.outboxEvent.create({
        data: { type: 'order.fulfilled', entityId: orderId, publishedAt: new Date() },
      });
      return { id, orderId };
    };
    const confirmation = () =>
      vi.spyOn(worker.app.get(ChannelAdapters).of(channel), 'confirmFulfilment').mockResolvedValue();
    /** Runs the newest job. Returns what it threw. */
    const tell = async (orderId: string) => {
      const { id } = await db.outboxEvent.findFirstOrThrow({
        where: { type: 'order.fulfilled', entityId: orderId },
        orderBy: { id: 'desc' },
      });
      return worker.handlers.handle('order.fulfilled', orderId, id).then(
        () => undefined,
        (error: Error) => error,
      );
    };
    const sweep = async () => (await worker.app.get(Sweeper).runOnce())['channel-confirmations'];

    it('happens once per order, and never for the website', async () => {
      const { id, orderId } = await delivered();
      const confirm = confirmation();
      expect(await tell(orderId)).toBeUndefined();
      expect(await tell(orderId)).toBeUndefined();
      expect(confirm).toHaveBeenCalledExactlyOnceWith(id);
      expect((await order()).channelConfirmedAt).not.toBeNull();

      await db.order.updateMany({ data: { channel: 'WEBSITE', channelConfirmedAt: null } });
      expect(await tell(orderId)).toBeUndefined();
      expect(confirm).toHaveBeenCalledTimes(1);
      shift = HOUR;
      expect(await sweep()).toBe(0);
    });

    it('is brought back when its job is lost, until it has worked', async () => {
      const { orderId } = await delivered();
      confirmation();
      expect(await sweep()).toBe(0);
      shift = 11 * MINUTE;
      expect(await sweep()).toBe(1);
      expect(await tell(orderId)).toBeUndefined();
      await db.outboxEvent.updateMany({ data: { publishedAt: new Date() } });
      shift = HOUR;
      expect(await sweep()).toBe(0);
    });

    it('is brought back by what the units say, whatever flags the order has', async () => {
      const { orderId } = await delivered();
      await db.order.updateMany({
        data: { status: 'NEEDS_ATTENTION', attentionReason: 'SURPLUS_ESIM' },
      });
      const { id: itemId } = await db.orderItem.create({
        data: {
          orderId,
          externalLineId: 'cancelled',
          sku,
          productId: (await db.orderItem.findFirstOrThrow()).productId,
          titleSnapshot: 'Cancelled after it was bought',
          unitPriceMyr: '10',
          quantity: 1,
          cancelledAt: new Date(),
        },
      });
      await db.esimUnit.create({
        data: { orderItemId: itemId, unitIndex: 1, status: 'ISSUED', deliveryHold: true },
      });
      shift = 11 * MINUTE;
      expect(await sweep()).toBe(1);
    });

    it.each([
      ['a unit is still to be delivered', () => db.esimUnit.updateMany({ data: { status: 'ISSUED' } })],
      ['nothing was delivered', () => db.esimUnit.updateMany({ data: { status: 'REFUNDED' } })],
      ['an item lacks units', () => db.orderItem.updateMany({ data: { quantity: 2 } })],
      ['the order was cancelled', () => db.order.updateMany({ data: { cancelledAt: new Date() } })],
    ])('is not brought back when %s', async (_, change) => {
      await delivered();
      await change();
      shift = 11 * MINUTE;
      expect(await sweep()).toBe(0);
    });

    it('is tried for 24 hours, then left to staff', async () => {
      const { orderId } = await delivered();
      const confirm = confirmation().mockRejectedValue(new Error('HTTP 500'));
      expect(await tell(orderId)).toBeInstanceOf(RetryLater);
      shift = DAY - MINUTE;
      // The sweep's events don't start the 24 hours again.
      expect(await sweep()).toBe(1);
      expect(await tell(orderId)).toBeInstanceOf(RetryLater);
      expect((await order()).attentionReason).toBeNull();
      shift = DAY + MINUTE;
      expect(await tell(orderId)).toBeInstanceOf(UnrecoverableError);
      expect(await order()).toMatchObject({
        status: 'NEEDS_ATTENTION',
        attentionReason: 'CONFIRM_FAILED',
        channelConfirmedAt: null,
      });
      expect(logged('error')).toEqual([expect.stringContaining(orderId)]);
      await db.outboxEvent.updateMany({ data: { publishedAt: new Date() } });
      shift = 2 * DAY;
      expect(await sweep()).toBe(0);

      // Whoever starts it once more can still succeed.
      confirm.mockResolvedValue();
      expect(await tell(orderId)).toBeUndefined();
      expect(await order()).toMatchObject({ status: 'DELIVERED', attentionReason: null });
    });

    it('ends a job that fails while a newer one exists', async () => {
      const { orderId } = await delivered();
      confirmation().mockRejectedValue(new Error('HTTP 500'));
      const { id: older } = await db.outboxEvent.findFirstOrThrow();
      await db.outboxEvent.create({ data: { type: 'order.fulfilled', entityId: orderId } });
      await expect(
        worker.handlers.handle('order.fulfilled', orderId, older),
      ).resolves.toBeUndefined();
    });
  });

  describe('a buyer without an email', () => {
    const state = () => mocks.marketplaceState(name);
    /** Buys and issues the eSIM of a new order, and runs its jobs until `check` passes. */
    const sell = async (check: () => Promise<void>, body: object = {}) => {
      const id = await create({ buyerEmail: '', buyerId: '700700701', ...body });
      await pushed(1);
      await withWebhooks(check);
      return id;
    };
    const issued = async () => {
      const id = await create({ buyerEmail: '', buyerId: '700700701' });
      await pushed(1);
      await withWebhooks(async () => expect((await state()).messages).toHaveLength(1));
      // Back to the moment before the message.
      await db.deliveryAttempt.deleteMany();
      await db.esimUnit.updateMany({ data: { status: 'ISSUED', deliveredAt: null } });
      await db.order.updateMany({ data: { status: 'PROCESSING', channelConfirmedAt: null } });
      await db.outboxEvent.deleteMany();
      return { id, unitId: (await db.esimUnit.findFirstOrThrow()).id };
    };
    const deliver = (unitId: string) => worker.app.get(DeliveryService).deliver(unitId);
    const attempts = () => db.deliveryAttempt.findMany({ orderBy: { id: 'asc' } });

    it('gets the same link in the chat, and the marketplace is told', async () => {
      const id = await sell(async () => expect((await order()).status).toBe('DELIVERED'));
      const [message, ...others] = (await state()).messages;
      expect(others).toEqual([]);
      expect(message).toEqual({
        buyerId: '700700701',
        text: expect.stringMatching(/\/order\/[\w-]{43}\n/),
      });
      expect(message!.text).toContain(`Order ${id}: 1 eSIM is ready.`);
      expect(message!.text).not.toContain('LPA:');
      expect(await mocks.mails()).toEqual([]);
      expect(await order()).toMatchObject({
        buyerExternalId: '700700701',
        attentionReason: null,
        channelConfirmedAt: expect.any(Date),
      });
      expect(await attempts()).toMatchObject([{ medium: 'CHAT', status: 'SENT', error: null }]);
      const all = JSON.stringify(Object.values(logs).flatMap((spy) => spy.mock.calls));
      expect(all).not.toContain('700700701');
      expect(all).not.toContain('eSIM is ready');
      expect(all).not.toMatch(/\/order\/[\w-]{43}/);
    });

    it('gets an email instead as soon as there is an address', async () => {
      await sell(async () => expect(await mocks.mails()).toHaveLength(0), { state: 'unpaid' });
      await db.order.updateMany({ data: { buyerEmail: BUYER } });
      const { externalOrderId } = await order();
      await change(externalOrderId, { state: 'paid', updatedAt: Math.floor(Date.now() / 1000) + 1 });
      await withWebhooks(async () => expect(await mocks.mails()).toHaveLength(1));
      expect((await state()).messages).toEqual([]);
    });

    it('is left to staff once the marketplace refuses the message', async () => {
      await mocks.clearScenarios();
      const { id, unitId } = await issued();
      await mocks.scenario(`${name}.chat`, 'refused');
      expect(await deliver(unitId)).toBe('NO_EMAIL');
      expect(await order()).toMatchObject({
        status: 'NEEDS_ATTENTION',
        attentionReason: 'NO_BUYER_EMAIL',
      });
      expect(await attempts()).toMatchObject([
        { medium: 'CHAT', status: 'FAILED', error: expect.stringMatching(/^CHAT: [\w-]+$/) },
      ]);
      // Neither another job nor the sweep tries again.
      expect(await deliver(unitId)).toBe('NO_EMAIL');
      expect((await state()).messages).toHaveLength(1);
      await db.$executeRaw`UPDATE "EsimUnit" SET "updatedAt" = now() - interval '1 hour'`;
      await db.$executeRaw`UPDATE "DeliveryAttempt" SET "updatedAt" = now() - interval '1 hour'`;
      expect((await worker.app.get(Sweeper).runOnce()).deliveries).toBe(0);

      // An address that comes later is used.
      const intake = worker.app.get(OrderIntakeService);
      const version = await worker.app.get(ChannelAdapters).of(channel).fetchOrder(id);
      await intake.upsert({ ...version, buyerEmail: BUYER });
      expect((await order()).attentionReason).toBeNull();
      await worker.runAllJobs();
      expect(await mocks.mails()).toMatchObject([{ to: BUYER }]);
      expect((await order()).status).toBe('DELIVERED');
    });

    it.each(['fail', 'rate_limited', 'timeout_after_accept'])(
      'is written to again after %s, for 24 hours',
      async (behaviour) => {
        const { unitId } = await issued();
        await mocks.scenario(`${name}.chat`, behaviour, 10);
        await expect(deliver(unitId)).rejects.toMatchObject({ name: 'MarketplaceError' });
        expect((await order()).attentionReason).toBeNull();
        await db.$executeRaw`UPDATE "EsimUnit" SET "updatedAt" = now() - interval '1 hour'`;
        await db.$executeRaw`UPDATE "DeliveryAttempt" SET "updatedAt" = now() - interval '1 hour'`;
        expect((await worker.app.get(Sweeper).runOnce()).deliveries).toBe(1);
        shift = DAY + MINUTE;
        await expect(deliver(unitId)).rejects.toBeInstanceOf(UnrecoverableError);
        expect((await order()).attentionReason).toBe('DELIVERY_FAILED');
        expect(await deliver(unitId)).toBe('HELD');
      },
    );

    it('has a new 24 hours for an email after the chat failed', async () => {
      const { id, unitId } = await issued();
      await mocks.scenario(`${name}.chat`, 'fail', 10);
      await deliver(unitId).catch(() => {});
      const version = await worker.app.get(ChannelAdapters).of(channel).fetchOrder(id);
      await worker.app.get(OrderIntakeService).upsert({ ...version, buyerEmail: BUYER });
      shift = DAY + MINUTE;
      await mocks.scenario('mail', 'fail');
      await expect(deliver(unitId)).rejects.toThrow('MAIL_HTTP_500');
      expect((await order()).attentionReason).toBeNull();
    });

    it('gets another message if its link was ended while it was sent, but not for a new address', async () => {
      const { unitId } = await issued();
      const adapter = worker.app.get(ChannelAdapters).of(channel);
      const send = adapter.messageBuyer!.bind(adapter);
      const during = (change: () => Promise<unknown>) =>
        vi.spyOn(adapter, 'messageBuyer').mockImplementationOnce(async (message) => {
          await change();
          await send(message);
        });
      const { id: orderId } = await order();
      during(() => testApp.app.get(OrderPageLinks).renew(orderId));
      await deliver(unitId);
      expect((await db.esimUnit.findFirstOrThrow()).status).toBe('ISSUED');
      during(() => db.order.updateMany({ data: { correctedEmail: BUYER } }));
      await deliver(unitId);
      expect((await db.esimUnit.findFirstOrThrow()).status).toBe('DELIVERED');
      const links = (await state()).messages.map(({ text }) => /\/order\/\S+/.exec(text)![0]);
      expect(links[2]).not.toBe(links[1]);
    });

    it('is not written to twice at once, and a dead sender is taken over', async () => {
      const { unitId } = await issued();
      await db.deliveryAttempt.create({ data: { unitId, medium: 'CHAT' } });
      await expect(deliver(unitId)).rejects.toBeInstanceOf(RetryLater);
      shift = 3 * MINUTE;
      expect(await deliver(unitId)).toBe('SENT');
      expect(await attempts()).toMatchObject([
        { status: 'FAILED', error: 'TAKEN_OVER' },
        { medium: 'CHAT', status: 'SENT' },
      ]);
      expect((await state()).messages).toHaveLength(2);
    });
  });

  describe('an order that is paid when we first see it', () => {
    it('is held for staff if it is already finished', async () => {
      const run = await fetchJob(await create({ state: 'completed' }));
      expect(await run()).toBeUndefined();
      expect(await order()).toMatchObject({
        status: 'NEEDS_ATTENTION',
        attentionReason: 'FIRST_SEEN_LATE',
        paidAt: expect.any(Date),
      });
      expect((await order()).items[0]!.units).toMatchObject([
        { status: 'PENDING', deliveryHold: true },
      ]);
      expect(await db.esimPurchase.count()).toBe(0);
      const before = await order();
      expect(await run()).toBeUndefined();
      expect(await order()).toEqual(before);
    });

    it('is held as well if we knew it only as unpaid', async () => {
      const id = await create({ state: 'unpaid' });
      const run = await fetchJob(id);
      await run();
      // The mock sets the payment time.
      await change(id, { state: 'paid' });
      await change(id, { state: 'completed' });
      await run();
      expect((await order()).attentionReason).toBe('FIRST_SEEN_LATE');
      expect(await db.esimPurchase.count()).toBe(0);
    });

    it('goes on as before if we already knew it as paid', async () => {
      const id = await create();
      const run = await fetchJob(id);
      await run();
      const before = await order();
      await change(id, { state: 'completed' });
      await run();
      expect(await order()).toEqual(before);
      expect(await db.esimPurchase.count()).toBe(1);
    });
  });

  it('reads a push with only the fields that name its order', async () => {
    const push = `${name}.push`;
    await mocks.scenario(push, 'minimal_push');
    const id = await create({ state: 'unpaid' });
    await pushed(1);
    await runJobs();
    expect((await order()).paidAt).toBeNull();
    // Without a status or time of its own, the next one must not count as a repeat.
    await sleep(1001);
    await mocks.scenario(push, 'minimal_push');
    await change(id, { state: 'paid' });
    await pushed(2);
    await runJobs();
    expect((await order()).paidAt).not.toBeNull();
    expect(await inbound()).toMatchObject([{ error: null }, { error: null }]);
  });

  it.each(['a\\u0000b', 'a\\ud800b'])('ends a signed push with %s for good', async (text) => {
    const body = JSON.stringify({ ...orderPush('ORDER1'), note: 'NOTE' }).replace('NOTE', text);
    expect((await post(body)).status).toBe(200);
    expect((await post(body)).status).toBe(200);
    await runJobs();
    expect(await inbound()).toMatchObject([{ error: 'MALFORMED', processedAt: expect.any(Date) }]);
  });

  it('takes a push at its address with a slash at the end or in other letters', async () => {
    const body = JSON.stringify(orderPush('ORDER1'));
    const headers = { 'Content-Type': 'application/json', Authorization: sign(body) };
    const paths = [`/webhooks/${name}/`, `/Webhooks/${name.toUpperCase()}`, `/webhooks/${name}/?a=1`];
    const replies = await Promise.all(
      paths.map((path) => fetch(`${baseUrl}${path}`, { method: 'POST', headers, body })),
    );
    expect(replies.map(({ status }) => status)).toEqual([200, 200, 200]);
  });

  it('keeps its turn while a poll reads many pages', async () => {
    await startPolling();
    const lastPolledAt = (await cursor()).lastPolledAt;
    passTime();
    const adapter = worker.app.get(ChannelAdapters).of(channel);
    vi.spyOn(adapter, 'listOrdersSince').mockImplementationOnce(async (_from, _to, betweenPages) => {
      const turn = async (): Promise<void> => {
        if (shift >= 30 * MINUTE) return;
        shift += 9 * MINUTE;
        await betweenPages!();
        // Its turn still lasts for a while, whatever the last page took.
        expect((await cursor()).leasedUntil!.getTime()).toBeGreaterThan(Date.now() + shift + 9 * MINUTE);
        await turn();
      };
      await turn();
      return ['SLOW'];
    });
    await pollAll();
    expect(await fetches()).toEqual([`${channel}:ORDER:SLOW`]);
    expect((await cursor()).lastPolledAt.getTime()).toBeGreaterThan(lastPolledAt.getTime());
    expect((await cursor()).leasedUntil).toBeNull();
    expect(logged('error')).toEqual([]);
  });

  it('asks the database nothing between pages while most of its turn is left', async () => {
    await startPolling();
    const adapter = worker.app.get(ChannelAdapters).of(channel);
    const pagesTake = async (pages: number, minutes: number) => {
      passTime();
      vi.spyOn(adapter, 'listOrdersSince').mockImplementationOnce(async (_from, _to, betweenPages) => {
        const turn = async (page: number): Promise<void> => {
          if (page === 0) return;
          shift += (minutes * MINUTE) / pages;
          await betweenPages!();
          await turn(page - 1);
        };
        await turn(pages);
        return ['MANY'];
      });
      return (await countQueries(() => pollAll())).count;
    };
    const one = await pagesTake(1, 1);
    expect(await pagesTake(50, 4)).toBe(one);
    // One statement each time half of it is gone.
    expect(await pagesTake(50, 7)).toBe(one + 1);
    expect(logged('error')).toEqual([]);
  });

  it('stops a poll between pages once another worker has its turn', async () => {
    await startPolling();
    passTime();
    const adapter = worker.app.get(ChannelAdapters).of(channel);
    const taken = new Date(Date.now() + HOUR);
    vi.spyOn(adapter, 'listOrdersSince').mockImplementationOnce(async (_from, _to, betweenPages) => {
      await db.syncCursor.updateMany({
        where: { source: `${channel}:ORDER` },
        data: { leasedUntil: taken },
      });
      shift += 6 * MINUTE;
      await betweenPages!();
      return ['LATE'];
    });
    await pollAll();
    expect(await fetches()).toEqual([]);
    expect((await cursor()).leasedUntil).toEqual(taken);
    expect(logged('error')).toEqual([expect.stringContaining('took longer than its lease')]);
  });
});

describe('Shopee orders', () => {
  const { sku } = KITS[0]!;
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

  it.each([
    ['READY_TO_SHIP', false],
    ['PROCESSED', false],
    ['RETRY_SHIP', false],
    ['INVOICE_PENDING', false],
    ['SHIPPED', true],
    ['TO_CONFIRM_RECEIVE', true],
    ['TO_RETURN', true],
    ['COMPLETED', true],
  ])('takes %s as late: %s', async (state, isLate) => {
    expect(await fetchOrder(await create({ state }))).toMatchObject({ paymentState: 'PAID', isLate });
  });

  it('leaves out what is cancelled of an order, and names lines that are gone', async () => {
    const extra = { line_item_id: 1, active_qty: 0, cancelled_qty: 2 };
    const id = await create({
      items: [
        { sku, quantity: 2, extra },
        { sku, quantity: 3, extra: { line_item_id: 2, active_qty: 2, cancelled_qty: 1 } },
      ],
    });
    const { paymentState, items, cancelledLineIds } = await fetchOrder(id);
    expect(paymentState).toBe('PAID');
    expect(items.map(({ quantity }) => quantity)).toEqual([2]);
    expect(cancelledLineIds).toEqual([expect.stringMatching(/-1$/)]);
  });

  it.each([
    ['IN_CANCEL', 'UNPAID'],
    // The request may be long settled: only the status says whether one is open.
    ['READY_TO_SHIP', 'PAID'],
  ])('reads a requested cancellation in status %s as %s', async (state, expected) => {
    const id = await create({ state, items: [{ sku, extra: { cancel_requested_qty: 1 } }] });
    expect((await fetchOrder(id)).paymentState).toBe(expected);
  });

  it.each<[string, boolean, object]>([
    ['the buyer paid the full price', false, {}],
    ['a voucher lowered the total', true, { extra: { total_amount: 15 } }],
    ['the total is not known yet', true, { extra: { total_amount: null } }],
    [
      'the item is part of a bundle',
      true,
      { items: [{ sku, price: '20.00', extra: { promotion_type: 'bundle_deal' } }] },
    ],
  ])('says whether a price is an estimate: %s', async (_, expected, body) => {
    const id = await create({ items: [{ sku, price: '20.00' }], ...body });
    const [item] = (await fetchOrder(id)).items;
    expect(item!.priceIsEstimate).toBe(expected);
    const { calls } = await mocks.marketplaceState('shopee');
    expect(calls.join()).not.toContain('escrow');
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

  it.each([
    ['pending', false],
    ['topack', false],
    ['packed', false],
    ['repacked', false],
    ['ready_to_ship', false],
    ['toship', false],
    ['shipping', true],
    ['shipped', true],
    ['delivered', true],
    ['failed', true],
    ['failed_delivery', true],
    ['lost', true],
    ['lost_by_3pl', true],
    ['damaged_by_3pl', true],
    ['returned', true],
    ['shipped_back', true],
    ['shipped_back_success', true],
    ['shipped_back_failed', true],
    ['package_scrapped', true],
  ])('takes %s as late: %s', async (state, isLate) => {
    expect(await fetchOrder(await create({ state }))).toMatchObject({ paymentState: 'PAID', isLate });
  });

  describe('a cancelled item', () => {
    /** Two items of 10.00 each. Returns a function that fetches the order and stores it. */
    const two = async (state = 'paid') => {
      const id = await create({ items: [{ sku, quantity: 2, price: '10.00' }], state });
      const [first, second] = (await linesOf(id)).map((line) => line.id) as [string, string];
      const store = async () =>
        worker.app.get(OrderIntakeService).upsert(await fetchOrder(id));
      return { id, first, second, store };
    };
    const stored = async () => {
      const order = await db.order.findFirstOrThrow();
      const items = await db.orderItem.findMany({
        include: { units: { include: { purchases: true } } },
      });
      return {
        gross: order.grossMyr.toFixed(2),
        reason: order.attentionReason,
        units: Object.fromEntries(
          items.map(({ externalLineId, units: [unit] }) => [
            externalLineId,
            [unit!.status, unit!.deliveryHold, unit!.purchases[0]?.status],
          ]),
        ),
      };
    };

    it('before intake is not stored', async () => {
      const { id, first, second, store } = await two();
      await change(id, { lineId: first, state: 'cancelled' });
      await store();
      await store();
      expect(await stored()).toEqual({
        gross: '10.00',
        reason: null,
        units: { [second]: ['PENDING', false, 'CREATED'] },
      });
    });

    it.each(['unpaid', 'paid'])('of an order stored as %s is not bought', async (state) => {
      const { id, first, second, store } = await two(state);
      await store();
      await change(id, { lineId: first, state: 'cancelled' });
      await change(id, { lineId: second, state: 'paid' });
      await store();
      const expected = {
        gross: '10.00',
        reason: null,
        units: {
          [first]: ['CANCELLED', false, state === 'paid' ? 'CANCELLED' : undefined],
          [second]: ['PENDING', false, 'CREATED'],
        },
      };
      expect(await stored()).toEqual(expected);
      const events = await db.outboxEvent.count();
      await store();
      expect(await stored()).toEqual(expected);
      expect(await db.outboxEvent.count()).toBe(events);
      await worker.runAllJobs();
      expect(await mocks.orders()).toHaveLength(1);
    });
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
