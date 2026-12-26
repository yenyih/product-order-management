import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { money } from '@esim/domain';
import { signProvider } from '@esim/domain/signature';
import { Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Clock } from '../src/clock.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { FinanceHandler } from '../src/finance/finance.handler.js';
import { DeliveryHandler } from '../src/fulfilment/delivery.handler.js';
import { EsimStatusService } from '../src/fulfilment/esim-status.service.js';
import { IssueService } from '../src/fulfilment/issue.service.js';
import { PurchaseService } from '../src/fulfilment/purchase.service.js';
import { RetryRefusedError } from '../src/fulfilment/retry-rules.js';
import { ReconcileService } from '../src/fulfilment/reconcile.service.js';
import type { UnitStatus } from '../src/generated/prisma/client.js';
import { type NormalisedOrder, OrderIntakeService } from '../src/orders/order-intake.service.js';
import { RetryLater } from '../src/outbox/handlers.js';
import { OutboxService } from '../src/outbox/outbox.service.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { ProviderClient } from '../src/provider/provider.client.js';
import { ProviderError } from '../src/provider/provider.types.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { createListing, createOrder, createProduct, createPurchase } from './helpers/factories.js';
import { startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { seeded } from './helpers/random.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

/** In the mock's catalogue. */
const PRODUCT_CODE = 'A-0047-ES-AU-MQ-T-K7-3D/60D-5GB';
const MINUTE = 60_000;
const STAFF = '01890000-0000-7000-8000-000000000001';
const UNKNOWN_ID = '01890000-0000-7000-8000-000000000002';
const SUCCESS_REPLY = '{"code":"0000","msg":"success"}';

let testApp: TestApp;
let webhookUrl: string;
let db: PrismaService;
let valkey: Redis;
let provider: TestProviderMock;
let worker: TestWorker;
let purchases: PurchaseService;
let client: ProviderClient;
let productId: string;
let sku: string;
/** What the clock shows. Only `later` moves it. */
let now: number;
/** The units whose eSIM was handed on for delivery, once per event. */
let delivered: string[];
let staleFinances: string[];
let logs: Record<'log' | 'warn' | 'error', ReturnType<typeof vi.spyOn>>;

beforeAll(async () => {
  testApp = await startTestApp({ PROVIDER_TIMEOUT_MS: '250' });
  await testApp.app.listen(0, '127.0.0.1');
  const { port } = testApp.app.getHttpServer().address() as AddressInfo;
  webhookUrl = `http://127.0.0.1:${port}/webhooks/provider`;
  db = testApp.db;
  valkey = new Redis(testApp.valkeyUrl);
  provider = await startTestProvider({ webhookUrl, webhookDelayMs: 1 });
  await db.pricingSetting.create({ data: { markup: '1.5', usdMyrRate: '4' } });
  await db.user.create({
    data: { id: STAFF, email: 'staff@example.com', name: 'Staff', role: 'ADMIN', passwordHash: '' },
  });
  productId = (await createProduct(db, { productCode: PRODUCT_CODE })).id;
  sku = (await createListing(db, { productIds: [productId] })).variations[0]!.sku;
});

afterAll(async () => {
  valkey?.disconnect();
  await provider?.close();
  await testApp?.close();
  delete process.env.PROVIDER_TIMEOUT_MS;
});

beforeEach(async () => {
  await provider.reset();
  await db.$executeRaw`TRUNCATE "Order", "OutboxEvent", "InboundEvent", "IntegrationToken" CASCADE`;
  await valkey.flushdb();
  // The tests record what would be delivered instead.
  worker = await startTestWorker({ without: [DeliveryHandler, FinanceHandler] });
  purchases = worker.app.get(PurchaseService);
  client = worker.app.get(ProviderClient);
  now = Date.now();
  vi.spyOn(worker.app.get(Clock), 'now').mockImplementation(async () => new Date(now));
  delivered = [];
  staleFinances = [];
  worker.handlers.registerHandler('esim.issued', async (id) => void delivered.push(id));
  worker.handlers.registerHandler('finance.stale', async (id) => void staleFinances.push(id));
  logs = {
    log: vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {}),
    warn: vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}),
    error: vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {}),
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await worker?.close();
});

const later = (ms: number) => (now += ms);
const logged = () => JSON.stringify(Object.values(logs).flatMap((spy) => spy.mock.calls));

let orderNumber = 0;
/** Takes in a paid order, and sends nothing yet. */
async function sell(quantity = 1) {
  const order: NormalisedOrder = {
    channel: 'SHOPEE',
    externalOrderId: `HOOK${++orderNumber}`,
    paymentState: 'PAID',
    buyerName: null,
    buyerEmail: null,
    orderedAt: new Date(),
    paidAt: new Date(),
    items: [{ externalLineId: '1', sku, title: '', unitPriceMyr: money('17.28'), quantity }],
  };
  const intake = testApp.app.get(OrderIntakeService);
  const { orderId } = await intake.upsert(order);
  const bought = await db.esimPurchase.findMany({
    where: { unit: { orderItem: { orderId } } },
    orderBy: { unit: { unitIndex: 'asc' } },
  });
  // The tests send purchases themselves.
  await db.outboxEvent.deleteMany();
  const cancel = () => intake.upsert({ ...order, paymentState: 'CANCELLED' });
  return { orderId, purchases: bought, purchase: bought[0]!, unitId: bought[0]!.unitId, cancel };
}
type Sold = Awaited<ReturnType<typeof sell>>;
type PurchaseRow = Sold['purchase'];

const state = async (purchaseId: string) => {
  const { unit, ...purchase } = await db.esimPurchase.findUniqueOrThrow({
    where: { id: purchaseId },
    include: { unit: { include: { orderItem: { include: { order: true } } } } },
  });
  return { purchase, unit, order: unit.orderItem.order };
};
const attempts = (unitId: string) =>
  db.esimPurchase.findMany({ where: { unitId }, orderBy: { attemptNo: 'asc' } });
const setUnit = (unitId: string, data: { status?: UnitStatus; deliveryHold?: boolean }) =>
  db.esimUnit.update({ where: { id: unitId }, data });

/** Runs every job until none is left. */
async function runJobs(timeoutMs?: number) {
  await worker.runAllJobs({ timeoutMs });
  expect(await worker.failedJobs()).toEqual([]);
}

/** Sends a purchase that the provider accepts. Its webhook never comes. */
async function submitWithoutWebhook({ id }: { id: string }) {
  await provider.scenario('create', 'no_webhook');
  await purchases.submit(id);
}
/** Sends a purchase that the provider refuses. */
async function submitRefused({ id }: { id: string }) {
  await provider.scenario('create', 'fail:4010');
  await purchases.submit(id);
}
/** The next attempt for a failed unit, not sent yet. */
async function retry(unitId: string) {
  const id = await purchases.retryFailed(unitId, STAFF);
  await db.outboxEvent.deleteMany({ where: { type: 'purchase.requested' } });
  return db.esimPurchase.findUniqueOrThrow({ where: { id } });
}

const esimOf = (purchase: { channelOrderNo: string }) => {
  const number = purchase.channelOrderNo.replace(/\W/g, '');
  return {
    orderNo: `PV${number}`,
    iccid: `ICCID${number}`,
    qrCode: `LPA:1$rsp.example$QR${number}`,
    imsi: `IMSI${number}`,
    latestActivationTime: '2027-01-09T14:26:03Z',
  };
};
const savedEsim = (purchase: { channelOrderNo: string }) => {
  const { orderNo, latestActivationTime, ...esim } = esimOf(purchase);
  return { ...esim, providerOrderNo: orderNo, latestActivationTime: new Date(latestActivationTime) };
};

interface Event {
  code: string;
  data: unknown;
}
type Key = Pick<PurchaseRow, 'idempotencyKey' | 'channelOrderNo'>;
const issued = (purchase: Key, esim: object = {}): Event => ({
  code: '0000',
  data: {
    eventType: 1,
    businessType: 'ESIM',
    idempotencyKey: purchase.idempotencyKey,
    orderInfo: { channelOrderNo: purchase.channelOrderNo, ...esimOf(purchase), ...esim },
  },
});
const failed = (purchase: Key, code = '5044'): Event => ({
  code,
  data: {
    eventType: 1,
    businessType: 'ESIM',
    idempotencyKey: purchase.idempotencyKey,
    orderInfo: { orderNo: esimOf(purchase).orderNo, channelOrderNo: purchase.channelOrderNo },
  },
});

let pushes = 0;
/** As the provider sends it: stamped and signed for this push. */
function signed({ code, data }: Event) {
  const timestamp = new Date(Date.UTC(2026, 0, 1) + ++pushes * 1000).toISOString();
  const body = { code, msg: 'success', timestamp, data };
  return { ...body, sign: signProvider(body, process.env.PROVIDER_WEBHOOK_SECRET!) };
}
async function post(body: unknown) {
  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=UTF-8' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}
/** Delivers the event, which has to be accepted. */
async function push(event: Event) {
  expect(await post(signed(event))).toEqual({ status: 200, text: SUCCESS_REPLY });
}
/** Delivers the event and lets the worker handle it. */
async function handle(event: Event) {
  await push(event);
  await runJobs();
}
/**
 * Delivers every event, then handles the two of a pair at once, for two pairs at a time, as a real
 * worker runs 5 jobs at once. Which of the two is started first alternates.
 */
async function raceInPairs(pairs: [Event, Event][]) {
  await Promise.all(pairs.flat().map(push));
  const stored = await db.inboundEvent.findMany();
  const nameOf = ({ code, data }: Event) => `${code} ${(data as Key).idempotencyKey}`;
  const ids = new Map(stored.map(({ id, payload }) => [nameOf(payload as unknown as Event), id]));
  const run = (event: Event) =>
    worker.handlers.handle('inbound.received', ids.get(nameOf(event))!, UNKNOWN_ID);
  for (let start = 0; start < pairs.length; start += 2) {
    const two = pairs.slice(start, start + 2).map(([first, second], offset) =>
      Promise.all(((start + offset) % 2 ? [second, first] : [first, second]).map(run)),
    );
    // eslint-disable-next-line no-await-in-loop -- two pairs at a time
    await Promise.all(two);
  }
}
const eventErrors = async () =>
  (await db.inboundEvent.findMany({ orderBy: { id: 'asc' } })).map(({ error }) => error);
const inboundCount = (count: number) =>
  vi.waitFor(async () => expect(await db.inboundEvent.count()).toBe(count), { timeout: 5000 });

describe('POST /webhooks/provider', () => {
  it('refuses a missing or wrong signature, and stores nothing', async () => {
    const { purchase } = await sell();
    const { sign, ...body } = signed(issued(purchase));
    const bodies = [
      body,
      { ...body, sign: '' },
      { ...body, sign: 'x' },
      { ...body, sign: sign.toUpperCase() },
      { ...body, sign, code: '5044' },
      { ...body, sign: signProvider(body, 'another-secret') },
      [],
      {},
    ];
    const replies = await Promise.all([...bodies.map(post), post('')]);
    expect(replies.map((reply) => reply.status)).toEqual(Array(9).fill(401));
    expect(JSON.parse(replies[0]!.text)).toEqual({
      code: 'UNAUTHORIZED',
      message: expect.any(String),
    });
    expect(await db.inboundEvent.count()).toBe(0);
    expect(await db.outboxEvent.count()).toBe(0);
  });

  it.each<[string, Event]>([
    ['an unknown order', issued({ idempotencyKey: 'nobody', channelOrderNo: 'SHP-NOBODY' })],
    ['an unknown event type', { code: '0000', data: { eventType: 9 } }],
    ['no data', { code: '0000', data: null }],
    ['a success without an eSIM', { code: '0000', data: { eventType: 1, idempotencyKey: 'x' } }],
    ['a status event without entries', { code: '0000', data: { eventType: 4 } }],
    ['a character the database cannot store', { code: '0000', data: { eventType: 9, note: 'a\u0000b' } }],
  ])('accepts %s, and ends it with an error that no sweep repeats', async (_, event) => {
    await handle(event);
    const [stored] = await db.inboundEvent.findMany();
    expect(stored).toMatchObject({
      source: 'PROVIDER',
      processedAt: new Date(now),
      error: expect.stringMatching(/^[A-Z_]+$/),
    });
    expect(stored!.dedupeKey).toMatch(/^[0-9a-f]{64}$/);
    await db.inboundEvent.updateMany({ data: { createdAt: new Date(now - 60 * MINUTE) } });
    expect(await worker.app.get(Sweeper).runOnce()).toMatchObject({ 'inbound-events': 0 });
  });

  it('stores the event and its job together, or neither', async () => {
    const { purchase } = await sell();
    const add = vi.spyOn(testApp.app.get(OutboxService), 'add');
    add.mockRejectedValueOnce(new Error('crash'));
    expect((await post(signed(issued(purchase)))).status).toBe(500);
    expect(await db.inboundEvent.count()).toBe(0);

    await push(issued(purchase));
    const [event] = await db.inboundEvent.findMany();
    expect(await db.outboxEvent.findMany()).toMatchObject([
      { type: 'inbound.received', entityId: event!.id },
    ]);
  });

  it('stores a repeat once, whatever its timestamp and the order of its fields', async () => {
    const { purchase } = await sell();
    const event = issued(purchase);
    await push(event);
    const { orderInfo, ...rest } = event.data as { orderInfo: object };
    const reversed = Object.fromEntries(Object.entries(orderInfo).reverse());
    await push({ data: { orderInfo: reversed, ...rest }, code: '0000' });
    expect(await db.inboundEvent.count()).toBe(1);
    // Not handled yet, so the repeat has queued it again.
    expect(await db.outboxEvent.count({ where: { type: 'inbound.received' } })).toBe(2);

    await runJobs();
    await push(event);
    expect(await db.outboxEvent.count({ where: { publishedAt: null } })).toBe(0);
    await push(failed(purchase));
    expect(await db.inboundEvent.count()).toBe(2);
  });

  it.each([
    [10_000, 100],
    [20_000, 1000],
  ])('refuses a body made costly by a %i-character key in %i KB at once', async (keyLength, kilobytes) => {
    const ones = Array(kilobytes * 512 - keyLength).fill(1).join();
    const replies = ['x', 'a'.repeat(32)].map(async (sign) => {
      const start = performance.now();
      const { status } = await post(`{"sign":"${sign}","${'k'.repeat(keyLength)}":[${ones}]}`);
      return { status, isQuick: performance.now() - start < 1000 };
    });
    expect(await Promise.all(replies)).toEqual(Array(2).fill({ status: 401, isQuick: true }));
    expect(await db.inboundEvent.count()).toBe(0);
  });

  it('takes bodies up to 1 MB, and no other route does', async () => {
    const event = (bytes: number) => ({ code: '0000', data: { eventType: 9, note: 'n'.repeat(bytes) } });
    await push(event(1_000_000));
    expect((await post(signed(event(1_100_000)))).status).toBe(413);
    const order = (bytes: number) =>
      fetch(webhookUrl.replace('/webhooks/provider', '/v1/orders'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.WEBSITE_API_KEY! },
        body: JSON.stringify({ note: 'n'.repeat(bytes) }),
      }).then(({ status }) => status);
    expect(await order(90_000)).toBe(400);
    expect(await order(110_000)).toBe(413);
  });

  it('replies while Valkey is down', async () => {
    const { DATABASE_URL, VALKEY_URL } = process.env;
    const offline = await startTestApp({ VALKEY_URL: 'redis://127.0.0.1:1' });
    try {
      await offline.app.listen(0, '127.0.0.1');
      const { port } = offline.app.getHttpServer().address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/webhooks/provider`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signed({ code: '0000', data: { eventType: 9 } })),
      });
      expect(await response.text()).toBe(SUCCESS_REPLY);
      expect(await offline.db.outboxEvent.count()).toBe(1);
    } finally {
      await offline.close();
      Object.assign(process.env, { DATABASE_URL, VALKEY_URL });
    }
  });
});

describe('a success', () => {
  it('stores each eSIM on its own unit, from the provider to the delivery queue', async () => {
    const { purchases: bought, orderId } = await sell(3);
    await Promise.all(bought.map(({ id }) => purchases.submit(id)));
    await inboundCount(3);
    await runJobs();

    const orders = await provider.orders();
    const after = await Promise.all(bought.map(({ id }) => state(id)));
    for (const { purchase, unit, order } of after) {
      const sold = orders.find((each) => each.idempotencyKey === purchase.idempotencyKey)!;
      expect(purchase).toMatchObject({
        status: 'SUCCEEDED',
        providerOrderNo: sold.orderNo,
        iccid: sold.iccid,
        qrCode: sold.qrCode,
        imsi: sold.imsi,
        latestActivationTime: new Date(sold.latestActivationTime),
        resolvedAt: new Date(now),
        failureCode: null,
      });
      expect(unit.status).toBe('ISSUED');
      expect(order).toMatchObject({ status: 'PROCESSING', attentionReason: null });
    }
    expect(delivered.sort()).toEqual(bought.map(({ unitId }) => unitId).sort());
    expect(staleFinances).toEqual([orderId, orderId, orderId]);
    expect((await db.inboundEvent.findMany()).map((event) => event.error)).toEqual([null, null, null]);
  });

  it('issues once when it comes 10 times at once with new timestamps', async () => {
    const { purchase, unitId } = await sell();
    await submitWithoutWebhook(purchase);
    await Promise.all(Array.from({ length: 10 }, () => push(issued(purchase))));
    expect(await db.inboundEvent.count()).toBe(1);
    const { id } = await db.inboundEvent.findFirstOrThrow();
    // Also when several workers handle it at once.
    await Promise.all(
      Array.from({ length: 5 }, () => worker.handlers.handle('inbound.received', id, UNKNOWN_ID)),
    );
    await runJobs();
    expect((await state(purchase.id)).purchase).toMatchObject(savedEsim(purchase));
    expect(delivered).toEqual([unitId]);
  });

  it.each(['duplicate_webhook', 'webhook_before_response'])('issues once with %s', async (behaviour) => {
    const { purchase, unitId } = await sell();
    await provider.scenario('create', behaviour);
    const submitting = purchases.submit(purchase.id);
    await inboundCount(1);
    await runJobs();
    await submitting;
    await runJobs();
    const [order] = await provider.orders();
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({ status: 'SUCCEEDED', providerOrderNo: order!.orderNo });
    expect(after.unit.status).toBe('ISSUED');
    expect(delivered).toEqual([unitId]);
  });

  it('that is handled before the create reply is kept', async () => {
    const { purchase, unitId } = await sell();
    const createOrder = client.createOrder.bind(client);
    vi.spyOn(client, 'createOrder').mockImplementationOnce(async (order, deadline) => {
      await provider.scenario('create', 'webhook_before_response');
      const reply = await createOrder(order, deadline);
      await runJobs();
      expect((await state(purchase.id)).purchase.status).toBe('SUCCEEDED');
      return reply;
    });
    await purchases.submit(purchase.id);
    expect((await state(purchase.id)).purchase.status).toBe('SUCCEEDED');
    expect(delivered).toEqual([unitId]);
  });

  it('is accepted for a purchase not marked as sent', async () => {
    const { purchase, unitId } = await sell();
    await handle(issued(purchase));
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({ status: 'SUCCEEDED', ...savedEsim(purchase) });
    expect(after.unit.status).toBe('ISSUED');
    expect(delivered).toEqual([unitId]);
    await purchases.submit(purchase.id);
    expect(await provider.orders()).toEqual([]);
  });

  it('is saved without times and numbers that the provider left out or garbled', async () => {
    const { purchase } = await sell();
    await handle(issued(purchase, { imsi: null, latestActivationTime: 'soon' }));
    expect((await state(purchase.id)).purchase).toMatchObject({
      status: 'SUCCEEDED',
      imsi: null,
      latestActivationTime: null,
    });
  });

  it.each(['0000-01-01T00:00:00Z', '1999-12-31T23:59:59Z', '2101-01-01T00:00:00Z'])(
    'is saved without a latest activation time of %s, which is logged',
    async (latestActivationTime) => {
      const { purchase } = await sell();
      await submitWithoutWebhook(purchase);
      await handle(issued(purchase, { latestActivationTime }));
      expect((await state(purchase.id)).purchase).toMatchObject({
        status: 'SUCCEEDED',
        iccid: esimOf(purchase).iccid,
        latestActivationTime: null,
      });
      expect(await eventErrors()).toEqual([null]);
      expect(logs.warn).toHaveBeenCalledWith(
        `Purchase ${purchase.id} has an unlikely latest activation time, which is left out`,
      );
    },
  );

  it('is stored but not delivered while the unit is on hold', async () => {
    const { purchase, unitId } = await sell();
    await submitWithoutWebhook(purchase);
    await setUnit(unitId, { deliveryHold: true });
    await handle(issued(purchase));
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({ status: 'SUCCEEDED', ...savedEsim(purchase) });
    expect(after.unit).toMatchObject({ status: 'ISSUED', deliveryHold: true });
    expect(delivered).toEqual([]);
  });

  it.each(['CANCELLED', 'REFUNDED'] as const)('is stored on a unit %s, and not delivered', async (status) => {
    const { purchase, unitId, orderId } = await sell();
    await submitWithoutWebhook(purchase);
    await setUnit(unitId, { status });
    await handle(issued(purchase));
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({ status: 'SUCCEEDED', ...savedEsim(purchase) });
    expect(after.unit.status).toBe(status);
    expect(after.order.attentionReason).toBe('BOUGHT_FOR_ENDED_UNIT');
    expect(delivered).toEqual([]);
    expect(staleFinances).toEqual([orderId]);
  });

  it('with another ICCID changes nothing, and is logged without it', async () => {
    const { purchase, unitId } = await sell();
    await handle(issued(purchase));
    const before = await state(purchase.id);
    await handle(issued(purchase, { iccid: 'ICCID-OTHER', qrCode: 'LPA:1$other$OTHER' }));
    const after = await state(purchase.id);
    expect(after.purchase).toEqual(before.purchase);
    expect(after.unit.status).toBe('ISSUED');
    expect(after.order).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attentionReason: 'ESIM_CONFLICT',
    });
    expect(await eventErrors()).toEqual([null, 'ESIM_CONFLICT']);
    expect(delivered).toEqual([unitId]);
    expect(logs.error).toHaveBeenCalledTimes(1);
    expect(String(logs.error.mock.calls[0])).toContain(purchase.id);
  });

  it.each(['iccid', 'orderNo'] as const)('with the %s of another purchase changes nothing', async (field) => {
    const { purchases: bought } = await sell(2);
    const [first, second] = bought as [PurchaseRow, PurchaseRow];
    await handle(issued(first));
    await submitWithoutWebhook(second);
    await handle(issued(second, { [field]: esimOf(first)[field] }));
    const after = await state(second.id);
    expect(after.purchase).toMatchObject({ status: 'SUBMITTED', iccid: null });
    expect(after.order.attentionReason).toBe('ESIM_CONFLICT');
    expect(logs.error).toHaveBeenCalledTimes(1);
    expect(await eventErrors()).toEqual([null, 'ESIM_CONFLICT']);
    expect(await db.inboundEvent.count({ where: { processedAt: null } })).toBe(0);
  });

  it('puts one eSIM on one unit when two orders get it at once', async () => {
    const bought = [(await sell()).purchase, (await sell()).purchase];
    const { iccid } = esimOf(bought[0]!);
    await Promise.all(bought.map((purchase) => push(issued(purchase, { iccid }))));
    const events = await db.inboundEvent.findMany();
    const results = await Promise.allSettled(
      events.map(({ id }) => worker.handlers.handle('inbound.received', id, UNKNOWN_ID)),
    );
    const errors = results.map((each) => (each.status === 'rejected' ? String(each.reason) : ''));
    expect(errors.join()).not.toContain(iccid);
    await runJobs();
    const after = await attemptsOf(bought);
    expect(after.map(({ status }) => status).sort()).toEqual(['CREATED', 'SUCCEEDED']);
  });

  it('wins over a failure for the same purchase at the same moment', async () => {
    const { purchases: bought } = await sell(10);
    await Promise.all(bought.map(submitWithoutWebhook));
    await raceInPairs(bought.map((each) => [issued(each), failed(each)]));
    await runJobs();
    for (const { purchase, unit, order } of await Promise.all(bought.map(({ id }) => state(id)))) {
      expect(purchase).toMatchObject({ status: 'SUCCEEDED', ...savedEsim(purchase), failureCode: null });
      expect(unit.status).toBe('ISSUED');
      expect(order.attentionReason).toBeNull();
    }
    expect(delivered.sort()).toEqual(bought.map(({ unitId }) => unitId).sort());
  });
});

const attemptsOf = (rows: { id: string }[]) =>
  db.esimPurchase.findMany({ where: { id: { in: rows.map(({ id }) => id) } } });

describe('a failure', () => {
  it('is saved with its code and order number, and staff can buy again', async () => {
    const { purchase, unitId, orderId } = await sell(2);
    await provider.scenario('create', 'issue_fail:5044');
    await purchases.submit(purchase.id);
    await inboundCount(1);
    await runJobs();
    const [order] = await provider.orders();
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({
      status: 'FAILED',
      failureCode: '5044',
      providerOrderNo: order!.orderNo,
      resolvedAt: new Date(now),
      boughtLateAt: null,
    });
    expect(after.unit.status).toBe('FAILED');
    expect(after.order).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attentionReason: 'PURCHASE_FAILED',
    });
    expect(staleFinances).toEqual([orderId]);
    expect(delivered).toEqual([]);

    const second = await retry(unitId);
    await purchases.submit(second.id);
    await inboundCount(2);
    await runJobs();
    const issuedNow = await state(second.id);
    expect(issuedNow.unit.status).toBe('ISSUED');
    expect(issuedNow.order.attentionReason).toBeNull();
    expect(delivered).toEqual([unitId]);
  });

  it('changes nothing after a success, or when it is repeated', async () => {
    const { purchase } = await sell();
    const issue = worker.app.get(IssueService);
    const { idempotencyKey } = purchase;
    await submitWithoutWebhook(purchase);
    const failure = { idempotencyKey, code: '5044' };
    expect(await issue.applyResult(failure)).toBe('FAILED');
    const before = await state(purchase.id);
    expect(await issue.applyResult(failure)).toBe('IGNORED');
    expect(await state(purchase.id)).toEqual(before);

    expect(await issue.applyResult({ idempotencyKey, code: '0000', esim: esimOf(purchase) })).toBe('ISSUED');
    const success = await state(purchase.id);
    expect(await issue.applyResult(failure)).toBe('IGNORED');
    expect(await issue.applyResult({ idempotencyKey, code: '0000', esim: esimOf(purchase) })).toBe('IGNORED');
    expect(await state(purchase.id)).toEqual(success);
    expect(await issue.applyResult({ idempotencyKey: 'nobody', code: '5044' })).toBe('IGNORED');
  });

  it.each(['CREATED', 'SUBMITTED', 'SUCCEEDED'] as const)(
    'of an older attempt leaves the unit alone while a newer one is %s',
    async (status) => {
      const { purchase, unitId } = await sell();
      await submitRefused(purchase);
      const second = await retry(unitId);
      if (status !== 'CREATED') await submitWithoutWebhook(second);
      if (status === 'SUCCEEDED') await handle(issued(second));
      const before = await state(second.id);
      await handle(failed(purchase));
      expect((await state(purchase.id)).purchase).toMatchObject({
        status: 'FAILED',
        failureCode: '5044',
        providerOrderNo: esimOf(purchase).orderNo,
      });
      const after = await state(second.id);
      expect(after.unit).toEqual(before.unit);
      expect(after.purchase).toEqual(before.purchase);
      expect(after.order.attentionReason).toBeNull();
    },
  );

  it.each(['CANCELLED', 'REFUNDED'] as const)('leaves a unit %s', async (status) => {
    const { purchase, unitId } = await sell();
    await submitWithoutWebhook(purchase);
    await setUnit(unitId, { status });
    await handle(failed(purchase));
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({ status: 'FAILED', failureCode: '5044' });
    expect(after.unit.status).toBe(status);
  });

  it('changes nothing for an attempt that was never sent and is cancelled', async () => {
    const { purchase, cancel } = await sell();
    await cancel();
    const before = await state(purchase.id);
    await handle(failed(purchase));
    expect(await state(purchase.id)).toEqual(before);
  });
});

describe('a success for a purchase marked as failed', () => {
  /** The first attempt was refused, and a second one has been created or sent. */
  async function sellTwice(send: (purchase: PurchaseRow) => Promise<unknown> = async () => {}) {
    const sold = await sell();
    await submitRefused(sold.purchase);
    const second = await retry(sold.unitId);
    await send(second);
    return { ...sold, second };
  }
  /** The first attempt was bought after all while the second is under way. */
  async function sellWithSurplus() {
    const sold = await sellTwice(submitWithoutWebhook);
    await handle(issued(sold.purchase));
    return sold;
  }
  /** The same, but its eSIM hasn't come yet. */
  async function sellWithLateOrder() {
    const sold = await sellTwice(submitWithoutWebhook);
    const { orderNo } = esimOf(sold.purchase);
    await db.esimPurchase.update({
      where: { id: sold.purchase.id },
      data: { boughtLateAt: new Date(now), providerOrderNo: orderNo },
    });
    await db.order.update({
      where: { id: sold.orderId },
      data: { status: 'NEEDS_ATTENTION', attentionReason: 'LATE_PURCHASE' },
    });
    return sold;
  }
  const expectIssued = async ({ id, unitId }: PurchaseRow, attentionReason: string | null = null) => {
    const after = await state(id);
    expect(after.purchase).toMatchObject({
      status: 'SUCCEEDED',
      ...savedEsim(after.purchase),
      failureCode: null,
      boughtLateAt: null,
      resolvedAt: new Date(now),
    });
    expect(after.unit.status).toBe('ISSUED');
    expect(after.order.attentionReason).toBe(attentionReason);
    expect(delivered).toEqual([unitId]);
  };

  it('is used when there is no other attempt', async () => {
    const { purchase } = await sell();
    await submitRefused(purchase);
    await handle(issued(purchase));
    await expectIssued(purchase);
  });

  it('is used, and cancels a newer attempt that was not sent', async () => {
    const { purchase, second } = await sellTwice();
    await handle(issued(purchase));
    await expectIssued(purchase);
    expect((await state(second.id)).purchase).toMatchObject({ status: 'CANCELLED', sendCount: 0 });
    await purchases.submit(second.id);
    expect(await provider.orders()).toEqual([]);
  });

  it('is kept as surplus while a newer attempt is under way', async () => {
    const { purchase, second, unitId } = await sellWithSurplus();
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({
      status: 'SURPLUS',
      ...savedEsim(purchase),
      boughtLateAt: new Date(now),
    });
    expect(after.unit.status).toBe('PURCHASING');
    expect(after.order).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attentionReason: 'LATE_PURCHASE',
    });
    expect((await state(second.id)).purchase.status).toBe('SUBMITTED');
    expect(delivered).toEqual([]);
    await expect(purchases.retryFailed(unitId, STAFF)).rejects.toMatchObject({ code: 'ALREADY_BOUGHT' });

    // Repeated, or followed by a failure, it stays.
    await handle(failed(purchase));
    expect(await state(purchase.id)).toEqual(after);
  });

  it.each(['a webhook', 'a refusal', 'a lookup'])(
    'is used once the newer attempt fails by %s, and nothing more is bought',
    async (way) => {
      const { purchase, second, unitId, orderId } = await sellTwice(async (newer) => {
        if (way === 'a webhook') return submitWithoutWebhook(newer);
        await provider.scenario('create', 'fail:2000');
        await expect(purchases.submit(newer.id)).rejects.toBeInstanceOf(RetryLater);
      });
      await handle(issued(purchase));
      expect((await state(purchase.id)).purchase.status).toBe('SURPLUS');
      staleFinances = [];
      if (way === 'a webhook') await handle(failed(second));
      else {
        if (way === 'a refusal') {
          await db.esimPurchase.update({ where: { id: second.id }, data: { failureCode: '4010' } });
        }
        later(10 * MINUTE);
        await purchases.submit(second.id);
        await runJobs();
      }
      expect((await state(second.id)).purchase.status).toBe('FAILED');
      await expectIssued(purchase);
      expect(staleFinances).toEqual([orderId]);
      expect(await attempts(unitId)).toHaveLength(2);
      expect((await provider.orders()).length).toBe(way === 'a webhook' ? 1 : 0);
    },
  );

  it('stays surplus once the newer attempt succeeds, and staff are told', async () => {
    const { purchase, second } = await sellWithSurplus();
    await handle(issued(second));
    await expectIssued(second, 'SURPLUS_ESIM');
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({
      status: 'SURPLUS',
      ...savedEsim(purchase),
      boughtLateAt: null,
    });
    expect(after.order.status).toBe('NEEDS_ATTENTION');
  });

  it('becomes surplus when the newer attempt has already succeeded', async () => {
    const { purchase, second } = await sellTwice(submitWithoutWebhook);
    await handle(issued(second));
    await handle(issued(purchase));
    await expectIssued(second, 'SURPLUS_ESIM');
    expect((await state(purchase.id)).purchase).toMatchObject({
      status: 'SURPLUS',
      ...savedEsim(purchase),
      boughtLateAt: null,
    });
  });

  it('gives one unit one eSIM when both attempts succeed at the same moment', async () => {
    const sold = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const order = await sell();
        await db.esimPurchase.update({ where: { id: order.purchase.id }, data: { status: 'FAILED', sendCount: 1 } });
        await setUnit(order.unitId, { status: 'PURCHASING' });
        const second = await createPurchase(db, order.unitId, { attemptNo: 2, status: 'SUBMITTED' });
        return { ...order, second };
      }),
    );
    await raceInPairs(sold.map(({ purchase, second }) => [issued(purchase), issued(second)]));
    await runJobs();
    expect(delivered.sort()).toEqual(sold.map(({ unitId }) => unitId).sort());
    for (const { purchase, second } of sold) {
      // eslint-disable-next-line no-await-in-loop -- a few rows
      expect((await attemptsOf([purchase, second])).map(({ status }) => status).sort()).toEqual([
        'SUCCEEDED',
        'SURPLUS',
      ]);
    }
  });

  describe('whose order is known, but not its eSIM', () => {
    it('is reopened once the newer attempt fails, and then issued', async () => {
      const { purchase, second } = await sellWithLateOrder();
      await handle(failed(second));
      const after = await state(purchase.id);
      expect(after.purchase).toMatchObject({ status: 'SUBMITTED', boughtLateAt: null });
      expect(after.unit.status).toBe('PURCHASING');
      expect(after.order.attentionReason).toBeNull();
      await handle(issued(purchase));
      await expectIssued(purchase);
    });

    it('becomes surplus once the newer attempt succeeds, and gets its eSIM later', async () => {
      const { purchase, second } = await sellWithLateOrder();
      await handle(issued(second));
      await expectIssued(second, 'SURPLUS_ESIM');
      expect((await state(purchase.id)).purchase).toMatchObject({
        status: 'SURPLUS',
        iccid: null,
        boughtLateAt: null,
      });
      await handle(issued(purchase));
      await expectIssued(second, 'SURPLUS_ESIM');
      expect((await state(purchase.id)).purchase).toMatchObject({
        status: 'SURPLUS',
        ...savedEsim(purchase),
      });
    });

    it('is no surplus if the provider then reports it as failed', async () => {
      const { purchase, second } = await sellWithLateOrder();
      await handle(issued(second));
      await handle(failed(purchase));
      expect((await state(purchase.id)).purchase).toMatchObject({ status: 'FAILED', failureCode: '5044' });
      await expectIssued(second);
    });

    it('loses its proof if the provider reports it as failed', async () => {
      const { purchase, second, unitId } = await sellWithLateOrder();
      await handle(failed(purchase));
      const after = await state(purchase.id);
      expect(after.purchase).toMatchObject({ status: 'FAILED', failureCode: '5044', boughtLateAt: null });
      expect(after.unit.status).toBe('PURCHASING');
      expect(after.order.attentionReason).toBeNull();
      await handle(failed(second));
      expect((await state(second.id)).unit.status).toBe('FAILED');
      // The mock did issue them.
      vi.spyOn(client, 'findOrder').mockResolvedValue(null);
      expect((await retry(unitId)).attemptNo).toBe(3);
    });
  });

  it.each(['CANCELLED', 'REFUNDED'] as const)('is stored on a unit %s, and not delivered', async (status) => {
    const { purchase, unitId } = await sell();
    await submitRefused(purchase);
    await setUnit(unitId, { status });
    await handle(issued(purchase));
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({ status: 'SUCCEEDED', ...savedEsim(purchase) });
    expect(after.unit.status).toBe(status);
    expect(after.order.attentionReason).toBe('BOUGHT_FOR_ENDED_UNIT');
    expect(delivered).toEqual([]);
  });

  it.each([
    ['the lookup of an unknown outcome', 'with'],
    ['the lookup of an unknown outcome', 'without'],
    ['the lookup after a late reply', 'with'],
    ['the lookup after a late reply', 'without'],
    ['a late reply that no lookup confirms', 'with'],
    ['a late reply that no lookup confirms', 'without'],
  ])('is not taken from %s, if a failure webhook %s an order number came since', async (source, number) => {
    const { purchase } = await sell();
    const { idempotencyKey, channelOrderNo } = purchase;
    const { orderNo } = esimOf(purchase);
    const failure =
      number === 'with'
        ? failed(purchase)
        : { code: '5044', data: { eventType: 1, idempotencyKey, orderInfo: { channelOrderNo } } };
    const findOrder = vi.spyOn(client, 'findOrder').mockImplementationOnce(async () => {
      await handle(failure);
      if (source.startsWith('a late reply')) throw new ProviderError('order/orders', 'test');
      return { orderNo, channelOrderNo, orderStatus: 'NOTACTIVE' };
    });
    if (source === 'the lookup of an unknown outcome') {
      await provider.scenario('create', 'fail:2000');
      await expect(purchases.submit(purchase.id)).rejects.toBeInstanceOf(RetryLater);
      await db.esimPurchase.update({ where: { id: purchase.id }, data: { failureCode: '4010' } });
    } else {
      vi.spyOn(client, 'createOrder').mockImplementationOnce(async () => {
        // Another worker has given up on it.
        const data = { status: 'FAILED', failureCode: '5044' } as const;
        await db.esimPurchase.update({ where: { id: purchase.id }, data });
        return { kind: 'ACCEPTED', providerOrderNo: orderNo };
      });
    }
    await purchases.submit(purchase.id);
    expect(findOrder).toHaveBeenCalledTimes(1);
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({
      status: 'FAILED',
      failureCode: '5044',
      providerOrderNo: number === 'with' ? orderNo : null,
      failureReportedAt: new Date(now),
      boughtLateAt: null,
    });
    expect(after.unit.status).toBe('FAILED');

    // A success is newer news, and leaves no trace of the failure.
    await handle(issued(purchase));
    expect((await state(purchase.id)).purchase).toMatchObject({
      status: 'SUCCEEDED',
      failureReportedAt: null,
    });
  });

  it('is not taken from a late reply after a failure webhook without an order number', async () => {
    const { purchase } = await sell();
    const { idempotencyKey } = purchase;
    vi.spyOn(client, 'createOrder').mockImplementationOnce(async () => {
      await handle({ code: '5044', data: { eventType: 1, idempotencyKey } });
      return { kind: 'ACCEPTED', providerOrderNo: esimOf(purchase).orderNo };
    });
    await provider.scenario('orders', 'fail:2000');
    await purchases.submit(purchase.id);
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({ status: 'FAILED', failureCode: '5044' });
    expect(after.unit.status).toBe('FAILED');
  });
});

describe('status events', () => {
  const issuedUnits = async (quantity: number) => {
    const sold = await sell(quantity);
    await db.$executeRaw`
      UPDATE "EsimPurchase" SET status = 'SUCCEEDED', "providerOrderNo" = 'PV' || id, iccid = 'ICCID' || id`;
    return attemptsOf(sold.purchases);
  };
  type Esim = Pick<PurchaseRow, 'iccid' | 'providerOrderNo'>;
  const profile = (rows: Esim[], state: string, updateTime: string): Event => ({
    code: '0000',
    data: {
      eventType: 4,
      businessType: 'ESIM',
      data: rows.map((row) => ({
        iccid: row.iccid,
        state,
        updateTime,
        iccidOrderList: ['PV-OTHER', row.providerOrderNo],
      })),
    },
  });
  const orderStatus = (rows: Esim[], status: string, statusChangeTime: string): Event => ({
    code: '0000',
    data: {
      eventType: 5,
      businessType: 'ESIM',
      data: rows.map((row) => ({
        orderNo: row.providerOrderNo,
        iccid: row.iccid,
        orderStatus: status,
        statusChangeTime,
      })),
    },
  });
  const T1 = '2026-02-01T10:00:00Z';
  const T2 = '2026-02-01T10:00:01Z';
  const T3 = '2026-02-03T10:00:00Z';

  it('come from the provider, and are saved with the time of activation', async () => {
    const { purchase } = await sell();
    await purchases.submit(purchase.id);
    await inboundCount(1);
    await runJobs();
    const [order] = await provider.orders();
    await provider.changeStatus(order!.orderNo, 'activated');
    await inboundCount(3);
    await runJobs();
    const { purchase: after } = await state(purchase.id);
    expect(after).toMatchObject({ profileState: 'Enabled', orderStatus: 'INUSE' });
    expect(after.activatedAt).toEqual(after.orderStatusAt);
    expect(after.profileStateAt).not.toBeNull();
  });

  it('never replace a newer one', async () => {
    const [row] = await issuedUnits(1);
    await handle(profile([row!], 'Enabled', T2));
    await handle(profile([row!], 'Installed', T1));
    await handle(orderStatus([row!], 'USED', T3));
    await handle(orderStatus([row!], 'NOTACTIVE', T2));
    // As old as the stored one.
    await handle(orderStatus([row!], 'EXPIRED', T3));
    expect((await state(row!.id)).purchase).toMatchObject({
      profileState: 'Enabled',
      profileStateAt: new Date(T2),
      orderStatus: 'USED',
      orderStatusAt: new Date(T3),
      activatedAt: null,
    });
  });

  it('give the earliest time of activation, in whatever order they come', async () => {
    const [row] = await issuedUnits(1);
    const activatedAt = async () => (await state(row!.id)).purchase.activatedAt;
    await handle(orderStatus([row!], 'USED', T3));
    await handle(orderStatus([row!], 'INUSE', T2));
    expect(await activatedAt()).toEqual(new Date(T2));
    await handle(orderStatus([row!], 'INUSE', T1));
    expect(await activatedAt()).toEqual(new Date(T1));
    await handle(orderStatus([row!], 'INUSE', '2026-02-05T00:00:00Z'));
    expect((await state(row!.id)).purchase).toMatchObject({
      orderStatus: 'INUSE',
      orderStatusAt: new Date('2026-02-05T00:00:00Z'),
      activatedAt: new Date(T1),
    });
  });

  it.each([
    ['profile', { state: null }],
    ['profile', { updateTime: 'yesterday' }],
    ['order', { orderStatus: '' }],
    ['order', { iccid: 7 }],
    ['order', null],
    // PostgreSQL has no year 0, and would refuse the statement for every entry.
    ['profile', { updateTime: '0000-01-01T00:00:00Z' }],
    ['order', { statusChangeTime: '0000-01-01T00:00:00Z' }],
    ['profile', { updateTime: '1999-12-31T23:59:59Z' }],
    ['order', { statusChangeTime: '2101-01-01T00:00:00Z' }],
  ] as const)('of type %s with one entry broken by %o still apply the others', async (type, broken) => {
    const rows = await issuedUnits(3);
    const event = type === 'profile' ? profile(rows, 'Enabled', T1) : orderStatus(rows, 'INUSE', T1);
    const { data } = event.data as { data: unknown[] };
    data[1] = broken && { ...(data[1] as object), ...broken };
    await handle(event);
    const applied = { where: { [type === 'profile' ? 'profileState' : 'orderStatus']: { not: null } } };
    expect((await db.esimPurchase.findMany(applied)).map(({ id }) => id).sort()).toEqual(
      [rows[0]!.id, rows[2]!.id].sort(),
    );
    expect(await eventErrors()).toEqual(['MALFORMED_ENTRIES:1']);
    expect(await db.inboundEvent.count({ where: { processedAt: null } })).toBe(0);
  });

  describe('for an order whose eSIM has not come yet', () => {
    const sweep = async () => {
      await db.inboundEvent.updateMany({ data: { createdAt: new Date(Date.now() - 3 * MINUTE) } });
      return (await worker.app.get(Sweeper).runOnce())['inbound-events'];
    };
    /** One eSIM is here, the other one's order was accepted. */
    const sellBoth = async () => {
      const [here] = await issuedUnits(1);
      const { purchase } = await sell();
      await submitWithoutWebhook(purchase);
      const { orderNo: providerOrderNo, iccid } = esimOf(purchase);
      await db.esimPurchase.update({ where: { id: purchase.id }, data: { providerOrderNo } });
      return { here: here!, purchase, coming: { providerOrderNo, iccid } };
    };

    it.each(['profile', 'order'])('of type %s wait for it, and apply the rest at once', async (type) => {
      const { here, purchase, coming } = await sellBoth();
      const make = type === 'profile' ? profile : orderStatus;
      const saved = type === 'profile' ? { profileState: 'NEW' } : { orderStatus: 'NEW' };
      await handle(make([here, coming], 'NEW', T1));
      expect((await state(here.id)).purchase).toMatchObject(saved);
      expect(await db.inboundEvent.findMany()).toMatchObject([{ processedAt: null, error: null }]);

      await handle(issued(purchase));
      expect(await sweep()).toBe(1);
      await runJobs();
      expect((await state(purchase.id)).purchase).toMatchObject(saved);
      expect(await db.inboundEvent.count({ where: { processedAt: null } })).toBe(0);
      expect(await eventErrors()).toEqual([null, null]);
    });

    it('are recognised by our own order number too', async () => {
      const { purchase } = await sell();
      const { orderNo, iccid } = esimOf(purchase);
      const event = orderStatus([{ iccid, providerOrderNo: orderNo }], 'INUSE', T1);
      const { data } = event.data as { data: object[] };
      Object.assign(data[0]!, { channelOrderNo: purchase.channelOrderNo });
      await handle(event);
      expect(await db.inboundEvent.count({ where: { processedAt: null } })).toBe(1);
    });

    it('end with an error after an hour', async () => {
      const { here, coming } = await sellBoth();
      const event = orderStatus([here, coming, here], 'INUSE', T1);
      (event.data as { data: unknown[] }).data[2] = {};
      await handle(event);
      later(59 * MINUTE);
      const { id } = await db.inboundEvent.findFirstOrThrow();
      await worker.handlers.handle('inbound.received', id, UNKNOWN_ID);
      expect(await db.inboundEvent.count({ where: { processedAt: null } })).toBe(1);
      later(2 * MINUTE);
      await worker.handlers.handle('inbound.received', id, UNKNOWN_ID);
      expect(await db.inboundEvent.findMany()).toMatchObject([
        { processedAt: new Date(now), error: 'MALFORMED_ENTRIES:1,UNKNOWN_ESIM' },
      ]);
    });
  });

  it('with many entries take as many statements as with one', async () => {
    const rows = await issuedUnits(50);
    const run = async (event: Event) => {
      await push(event);
      const { id } = await db.inboundEvent.findFirstOrThrow({ where: { processedAt: null } });
      return countQueries(() => worker.handlers.handle('inbound.received', id, UNKNOWN_ID));
    };
    const one = await run(orderStatus(rows.slice(0, 1), 'INUSE', T1));
    const all = await run(orderStatus(rows, 'USED', T2));
    expect(all.count).toBe(one.count);
    expect(await db.esimPurchase.count({ where: { orderStatus: 'USED' } })).toBe(50);
    // The newest of several entries for one eSIM counts.
    const several = orderStatus([rows[0]!, rows[0]!, rows[0]!], 'x', T3);
    const { data } = several.data as { data: { orderStatus: string; statusChangeTime: string }[] };
    Object.assign(data[0]!, { orderStatus: 'EXPIRED', statusChangeTime: '2026-02-04T00:00:00Z' });
    await run(several);
    expect((await state(rows[0]!.id)).purchase.orderStatus).toBe('EXPIRED');
  });

  it('ignore what fits no eSIM of ours by both numbers, and log it without the ICCID', async () => {
    const [first, second] = await issuedUnits(2);
    const strange = [
      { iccid: first!.iccid, providerOrderNo: 'PV-NOBODY' },
      { iccid: 'ICCID-NOBODY', providerOrderNo: first!.providerOrderNo },
      { iccid: second!.iccid, providerOrderNo: first!.providerOrderNo },
    ];
    const mixed = orderStatus([...strange, first!], 'EXPIRED', T3);
    const { data } = mixed.data as { data: object[] };
    Object.assign(data.at(-1)!, { orderStatus: 'INUSE', statusChangeTime: T1 });
    await handle(mixed);
    await handle(profile(strange, 'Enabled', T1));
    expect(await state(first!.id)).toMatchObject({ purchase: { orderStatus: 'INUSE', profileState: null } });
    expect(await state(second!.id)).toMatchObject({ purchase: { orderStatus: null, profileState: null } });
    expect(logs.warn).toHaveBeenCalledTimes(2);
    expect(logged()).not.toContain('ICCID');
    expect((await db.inboundEvent.findMany()).map((event) => event.error)).toEqual([
      'UNKNOWN_ESIM',
      'UNKNOWN_ESIM',
    ]);
  });

  it('can overlap in any order without a deadlock', async () => {
    const rows = await issuedUnits(30);
    await Promise.all(
      Array.from({ length: 6 }, (_, index) => {
        const time = `2026-02-01T10:00:0${index}Z`;
        return push(orderStatus(index % 2 ? rows : [...rows].reverse(), `S${index}`, time));
      }),
    );
    await Promise.all(
      (await db.inboundEvent.findMany()).map(({ id }) =>
        worker.handlers.handle('inbound.received', id, UNKNOWN_ID),
      ),
    );
    expect(await db.esimPurchase.count({ where: { orderStatus: 'S5' } })).toBe(30);
  });
});

it('an event that can never be handled ends after 24 hours', async () => {
  await push({ code: '0000', data: { eventType: 5, data: [] } });
  const { id } = await db.inboundEvent.findFirstOrThrow();
  const statuses = worker.app.get(EsimStatusService);
  vi.spyOn(statuses, 'applyOrderStatuses').mockRejectedValue(new Error('broken'));
  const run = () => worker.handlers.handle('inbound.received', id, UNKNOWN_ID);
  later(23 * 60 * MINUTE);
  await expect(run()).rejects.toThrow('broken');
  expect(await db.inboundEvent.findMany()).toMatchObject([{ processedAt: null, error: null }]);
  later(61 * MINUTE);
  await run();
  expect(await db.inboundEvent.findMany()).toMatchObject([
    { processedAt: new Date(now), error: 'GAVE_UP' },
  ]);
  expect(logs.error).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(new RegExp(`${id} .*given up: broken$`)),
  );
});

describe('reconciliation', () => {
  const reconcile = () => worker.app.get(ReconcileService).runOnce();
  const checks = async () =>
    (await db.outboxEvent.findMany({ where: { type: 'purchase.check' } })).map((e) => e.entityId);
  const hasEsim = () =>
    vi.waitFor(async () => {
      for (const order of await provider.orders()) expect(order.iccid).toBeDefined();
    });
  const reason = async (purchaseId: string) => (await state(purchaseId)).order.attentionReason;

  it('finds the eSIM of a lost webhook after 10 minutes', async () => {
    const { purchase, unitId } = await sell();
    await submitWithoutWebhook(purchase);
    await hasEsim();
    later(9 * MINUTE);
    expect(await reconcile()).toBe(0);
    later(MINUTE);
    expect(await reconcile()).toBe(1);
    expect(await reconcile()).toBe(0);
    await runJobs();
    const [order] = await provider.orders();
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({
      status: 'SUCCEEDED',
      iccid: order!.iccid,
      qrCode: order!.qrCode,
      latestActivationTime: new Date(order!.latestActivationTime),
    });
    expect(after.unit.status).toBe('ISSUED');
    expect(delivered).toEqual([unitId]);
    later(20 * MINUTE);
    expect(await reconcile()).toBe(0);
  });

  it('checks each open purchase once per 10 minutes, with one statement for any number', async () => {
    const { purchases: bought } = await sell(20);
    await Promise.all(bought.slice(1).map(submitWithoutWebhook));
    later(10 * MINUTE);
    const many = await countQueries(reconcile);
    expect(many.result).toBe(19);
    expect((await checks()).sort()).toEqual(bought.slice(1).map(({ id }) => id).sort());
    await db.outboxEvent.updateMany({ data: { publishedAt: new Date() } });
    expect(await reconcile()).toBe(0);
    await db.outboxEvent.updateMany({ data: { publishedAt: null } });
    // Not queued twice while the first waits, however long that takes.
    later(60 * MINUTE);
    expect(await reconcile()).toBe(0);
    await db.outboxEvent.updateMany({ data: { publishedAt: new Date() } });
    expect(await reconcile()).toBe(19);
    await db.esimPurchase.updateMany({ where: { id: { not: bought[1]!.id } }, data: { status: 'FAILED' } });
    await db.outboxEvent.deleteMany();
    const one = await countQueries(reconcile);
    expect(one.result).toBe(1);
    expect(one.count).toBe(many.count);
  });

  it('leaves alone what waits for no webhook', async () => {
    const add = async (data: Parameters<typeof createPurchase>[2]) => {
      const { units } = await createOrder(db, { productId, paidAt: new Date() });
      await createPurchase(db, units[0]!.id, { submittedAt: new Date(now), ...data });
    };
    await add({ status: 'SUBMITTED' });
    await add({ status: 'SUCCEEDED', providerOrderNo: 'PV-1' });
    await add({ status: 'FAILED', providerOrderNo: 'PV-2' });
    await add({ status: 'SURPLUS', providerOrderNo: 'PV-3' });
    later(15 * MINUTE);
    expect(await reconcile()).toBe(0);
  });

  it('queues one set of checks when two workers run it at once', async () => {
    const { purchases: bought } = await sell(5);
    await Promise.all(bought.map(submitWithoutWebhook));
    later(10 * MINUTE);
    await Promise.all([reconcile(), reconcile(), reconcile()]);
    expect(await checks()).toHaveLength(5);
  });

  it('fails a purchase whose order the provider shows as failed', async () => {
    const { purchase } = await sell();
    await provider.scenario('create', 'issue_fail:5044');
    vi.spyOn(testApp.app.get(OutboxService), 'add').mockRejectedValue(new Error('down'));
    await purchases.submit(purchase.id);
    await vi.waitFor(async () =>
      expect(await provider.orders()).toMatchObject([{ profileStatus: 'failed' }]),
    );
    later(10 * MINUTE);
    await reconcile();
    await runJobs();
    const [order] = await provider.orders();
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({
      status: 'FAILED',
      failureCode: 'ISSUE_FAILED',
      providerOrderNo: order!.orderNo,
    });
    expect(after.order.attentionReason).toBe('PURCHASE_FAILED');
  });

  it('waits for an order without a QR code, and flags it once after 30 minutes', async () => {
    const { purchase, unitId } = await sell();
    await submitWithoutWebhook(purchase);
    const order = {
      orderNo: (await state(purchase.id)).purchase.providerOrderNo!,
      channelOrderNo: purchase.channelOrderNo,
      orderStatus: 'NOTACTIVE',
      profileStatus: 'ungenerated',
    };
    vi.spyOn(client, 'findOrder').mockResolvedValue(order);
    later(29 * MINUTE);
    await reconcile();
    await runJobs();
    expect((await state(purchase.id)).purchase.status).toBe('SUBMITTED');
    expect(await reason(purchase.id)).toBeNull();

    later(MINUTE);
    await reconcile();
    expect((await state(purchase.id)).order).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attentionReason: 'PURCHASE_DELAYED',
    });
    const { updatedAt } = (await state(purchase.id)).order;
    await reconcile();
    expect((await state(purchase.id)).order.updatedAt).toEqual(updatedAt);

    vi.mocked(client.findOrder).mockRestore();
    await hasEsim();
    later(10 * MINUTE);
    await reconcile();
    await runJobs();
    expect(delivered).toEqual([unitId]);
    expect((await state(purchase.id)).order).toMatchObject({ status: 'PROCESSING', attentionReason: null });
  });

  it('flags what has no order number, and what was never sent', async () => {
    const [unknown, unsent, held] = [await sell(), await sell(), await sell()];
    await provider.scenario('create', 'fail:2000');
    await expect(purchases.submit(unknown.purchase.id)).rejects.toBeInstanceOf(RetryLater);
    await setUnit(held.unitId, { deliveryHold: true });
    later(31 * MINUTE);
    expect(await reconcile()).toBe(0);
    expect(await reason(unknown.purchase.id)).toBe('PURCHASE_DELAYED');
    expect(await reason(unsent.purchase.id)).toBe('PURCHASE_DELAYED');
    expect(await reason(held.purchase.id)).toBeNull();

    await unsent.cancel();
    expect((await state(unsent.purchase.id)).order).toMatchObject({
      status: 'CANCELLED',
      attentionReason: null,
    });
    later(10 * MINUTE);
    await db.esimPurchase.update({
      where: { id: unknown.purchase.id },
      data: { failureCode: '4010' },
    });
    await purchases.submit(unknown.purchase.id);
    expect(await reason(unknown.purchase.id)).toBe('PURCHASE_FAILED');
  });

  it('keeps the flag while another unit of the order still waits', async () => {
    const { purchases: bought } = await sell(2);
    const [first, second] = bought as [PurchaseRow, PurchaseRow];
    await submitWithoutWebhook(first);
    await submitWithoutWebhook(second);
    later(30 * MINUTE);
    const flagging = await countQueries(reconcile);
    // They would find the eSIMs.
    await db.outboxEvent.deleteMany({ where: { type: 'purchase.check' } });
    await handle(issued(first));
    expect(await reason(first.id)).toBe('PURCHASE_DELAYED');
    await handle(failed(second));
    expect(await reason(first.id)).toBe('PURCHASE_FAILED');

    const many = await Promise.all(Array.from({ length: 10 }, () => sell()));
    await Promise.all(many.map(({ purchase }) => submitWithoutWebhook(purchase)));
    later(30 * MINUTE);
    expect((await countQueries(reconcile)).count).toBe(flagging.count);
    expect(await Promise.all(many.map(({ purchase }) => reason(purchase.id)))).toEqual(
      Array(10).fill('PURCHASE_DELAYED'),
    );
  });

  it('drops the flag on a cancelled order once none of its purchases waits too long', async () => {
    const waiting = new Date(now - 31 * MINUTE);
    const flagged = async (sentAt: Date) => {
      const sold = await sell(2);
      const [first, second] = sold.purchases as [PurchaseRow, PurchaseRow];
      await submitWithoutWebhook(first);
      await db.esimPurchase.update({ where: { id: first.id }, data: { submittedAt: sentAt } });
      await db.esimPurchase.update({ where: { id: second.id }, data: { createdAt: waiting } });
      await reconcile();
      expect(await reason(first.id)).toBe('PURCHASE_DELAYED');
      await sold.cancel();
      return reason(first.id);
    };
    // Only the unsent one waited too long, and it is cancelled.
    expect(await flagged(new Date(now))).toBe('CANCELLED_AFTER_PURCHASE');
    expect(await flagged(waiting)).toBe('PURCHASE_DELAYED,CANCELLED_AFTER_PURCHASE');
  });

  it('queues its checks although flagging the delays fails, and reports that', async () => {
    const { purchase } = await sell();
    await submitWithoutWebhook(purchase);
    later(10 * MINUTE);
    const workerDb = worker.app.get(PrismaService);
    vi.spyOn(workerDb, 'runInTransaction').mockRejectedValueOnce(new Error('flagging broke'));
    await expect(reconcile()).rejects.toThrow('flagging broke');
    expect(await checks()).toEqual([purchase.id]);
  });

  it('resolves a purchase reopened after its webhook had come', async () => {
    const { purchase, unitId } = await sell();
    await submitWithoutWebhook(purchase);
    await hasEsim();
    const { orderNo } = (await provider.orders())[0]!;
    await db.esimPurchase.update({
      where: { id: purchase.id },
      data: { status: 'FAILED', providerOrderNo: null },
    });
    await setUnit(unitId, { status: 'FAILED' });
    await expect(purchases.retryFailed(unitId, STAFF)).rejects.toMatchObject({ code: 'ALREADY_BOUGHT' });
    expect((await state(purchase.id)).purchase).toMatchObject({ status: 'SUBMITTED', providerOrderNo: orderNo });
    later(10 * MINUTE);
    expect(await reconcile()).toBe(1);
    await runJobs();
    expect(delivered).toEqual([unitId]);
  });

  it.each([
    ['a usable order', undefined],
    ['a failed order', 'failed'],
  ])('ignores %s from a lookup that a webhook has overtaken', async (_, profileStatus) => {
    const { purchase } = await sell();
    await submitWithoutWebhook(purchase);
    later(10 * MINUTE);
    await reconcile();
    const { orderNo, imsi, iccid, qrCode } = esimOf(purchase);
    const webhook = profileStatus ? issued(purchase) : failed(purchase);
    let overtaken: unknown;
    vi.spyOn(client, 'findOrder').mockImplementationOnce(async (channelOrderNo) => {
      await push(webhook);
      const { id } = await db.inboundEvent.findFirstOrThrow();
      await worker.handlers.handle('inbound.received', id, UNKNOWN_ID);
      overtaken = await state(purchase.id);
      return { orderNo, channelOrderNo, orderStatus: 'NOTACTIVE', profileStatus, iccid, qrCode, imsi };
    });
    await runJobs();
    expect(overtaken).toMatchObject({ purchase: { status: profileStatus ? 'SUCCEEDED' : 'FAILED' } });
    expect(await state(purchase.id)).toEqual(overtaken);
  });

  it('tries a failed lookup again, and changes nothing meanwhile', async () => {
    const { purchase, unitId } = await sell();
    await submitWithoutWebhook(purchase);
    await hasEsim();
    later(10 * MINUTE);
    await reconcile();
    await provider.scenario('orders', 'fail:2000', 2);
    await runJobs();
    expect(delivered).toEqual([unitId]);
  });
});

it('ends 100 units issued or failed, one eSIM each, whatever the provider does', async ({
  onTestFailed,
}) => {
  const { random, pick } = seeded(onTestFailed);
  const sold = await Promise.all(Array.from({ length: 20 }, () => sell(5)));
  const units = sold.flatMap(({ purchases: bought }) => bought.map(({ unitId }) => unitId));
  const behaviours = [
    'success',
    'success',
    'timeout_after_accept',
    'rate_limited',
    'token_expired',
    'fail:2000',
    'fail:4010',
    'fail:4001',
    'duplicate_webhook',
    'webhook_before_response',
    'no_webhook',
    'no_webhook',
    'issue_fail:5044',
    'issue_fail:4010',
  ];
  for (const behaviour of Array.from({ length: 300 }, () => pick(behaviours))) {
    // eslint-disable-next-line no-await-in-loop -- the mock plays them in this order
    await provider.scenario('create', behaviour);
  }
  // Every look at the clock takes 5 seconds, so that jobs that wait for a time end.
  vi.mocked(worker.app.get(Clock).now).mockImplementation(async () => new Date(later(5000)));
  await db.runInTransaction((tx) =>
    worker.app.get(OutboxService).add(
      tx,
      sold.flatMap(({ purchases: bought }) =>
        bought.map(({ id }) => ({ type: 'purchase.requested' as const, entityId: id })),
      ),
    ),
  );

  const openUnits = () => db.esimUnit.count({ where: { status: { in: ['PENDING', 'PURCHASING'] } } });
  const refused: string[] = [];
  const retrySome = async () => {
    const failedUnits = await db.esimUnit.findMany({ where: { status: 'FAILED' } });
    const again = failedUnits.filter(() => random() < 0.6);
    const results = await Promise.allSettled(again.map(({ id }) => purchases.retryFailed(id, STAFF)));
    for (const result of results) {
      if (result.status === 'fulfilled') continue;
      if (!(result.reason instanceof RetryRefusedError)) throw result.reason;
      refused.push(result.reason.code);
    }
  };
  /**
   * The provider makes some of the orders that it had refused, while newer ones are under way. The
   * webhook always comes for these: nothing else can tell us about an order it has refused.
   */
  let soldLate = 0;
  const sellLate = async () => {
    const lost = await db.esimPurchase.findMany({
      where: { status: 'FAILED', providerOrderNo: null },
    });
    const late = lost.filter(() => random() < 0.3);
    await Promise.all(
      late.map(({ channelOrderNo, idempotencyKey }) =>
        client.createOrder({ productCode: PRODUCT_CODE, channelOrderNo, idempotencyKey }, Infinity),
      ),
    );
    await sleep(20);
    const made = (await provider.orders()).filter((order) =>
      late.some(({ idempotencyKey }) => idempotencyKey === order.idempotencyKey),
    );
    soldLate += made.length;
    await Promise.all(
      made.map(({ orderNo, iccid, qrCode, imsi, ...order }) =>
        iccid ? push(issued(order, { orderNo, iccid, qrCode, imsi })) : undefined,
      ),
    );
  };
  /** Webhooks come at any moment, also just when `runJobs` checks that nothing is left. */
  const runToEnd = (): Promise<void> =>
    runJobs(60_000).catch((error: Error) => {
      if (!error.message.startsWith('runAllJobs is stuck')) throw error;
      return runToEnd();
    });
  const round = async (left: number): Promise<void> => {
    await Promise.all([runToEnd(), ...(left > 4 ? [sellLate()] : [])]);
    later(11 * MINUTE);
    await worker.app.get(ReconcileService).runOnce();
    if (left > 4) await retrySome();
    if (left > 0 || (await openUnits()) > 0) {
      if (left < -10) throw new Error('Some units never end');
      await round(left - 1);
    }
  };
  await round(8);
  // The last webhooks.
  await sleep(50);
  await runToEnd();

  const rows = await db.esimPurchase.findMany();
  const orders = await provider.orders();
  const after = await db.esimUnit.findMany({ include: { purchases: true } });
  expect(after.map(({ id }) => id).sort()).toEqual([...units].sort());
  for (const unit of after) {
    expect(['ISSUED', 'FAILED']).toContain(unit.status);
    const live = unit.purchases.filter(({ status }) => status === 'SUCCEEDED');
    expect(live).toHaveLength(unit.status === 'ISSUED' ? 1 : 0);
  }
  expect(delivered.sort()).toEqual(
    after.filter(({ status }) => status === 'ISSUED').map(({ id }) => id).sort(),
  );
  // Each eSIM that the provider sold is on the purchase it was sold for, and we know of no other.
  const ofOurs = rows
    .filter((row) => row.iccid !== null)
    .map((row) => [row.channelOrderNo, row.providerOrderNo, row.iccid, row.qrCode].join());
  const ofProvider = orders
    .filter((order) => order.iccid !== undefined)
    .map((order) => [order.channelOrderNo, order.orderNo, order.iccid, order.qrCode].join());
  expect(ofOurs.sort()).toEqual(ofProvider.sort());
  // The run is worth something only if it got there.
  expect(soldLate).toBeGreaterThan(0);
  const failedOrders = orders.filter((order) => order.iccid === undefined);
  for (const order of failedOrders) {
    const row = rows.find((each) => each.idempotencyKey === order.idempotencyKey)!;
    expect(row.status).toBe('FAILED');
  }
  expect(await db.inboundEvent.count({ where: { OR: [{ processedAt: null }, { error: { not: null } }] } })).toBe(0);
  expect(await db.order.count({ where: { attentionReason: { contains: 'PURCHASE_DELAYED' } } })).toBe(0);

  const text = logged();
  for (const { iccid, qrCode } of orders) {
    if (!iccid) continue;
    expect(text).not.toContain(iccid);
    expect(text).not.toContain(qrCode!);
  }
  expect(text).not.toMatch(/LPA:|"sign"/);
  expect(refused.filter((code) => code !== 'ALREADY_BOUGHT' && code !== 'TRY_AGAIN_LATER')).toEqual([]);
}, 180_000);
