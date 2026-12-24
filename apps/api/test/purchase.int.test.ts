import { money } from '@esim/domain';
import { Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Clock } from '../src/clock.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { PurchaseService } from '../src/fulfilment/purchase.service.js';
import { type NormalisedOrder, OrderIntakeService } from '../src/orders/order-intake.service.js';
import { RetryLater } from '../src/outbox/handlers.js';
import { OutboxService } from '../src/outbox/outbox.service.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { ProviderClient } from '../src/provider/provider.client.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { createListing, createOrder, createProduct, createPurchase } from './helpers/factories.js';
import { startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

/** In the mock's catalogue. */
const PRODUCT_CODE = 'A-0047-ES-AU-MQ-T-K7-3D/60D-5GB';
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const STAFF = '01890000-0000-7000-8000-000000000001';
const UNKNOWN_ID = '01890000-0000-7000-8000-000000000002';

let testApp: TestApp;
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

beforeAll(async () => {
  testApp = await startTestApp({ PROVIDER_TIMEOUT_MS: '250' });
  db = testApp.db;
  valkey = new Redis(testApp.valkeyUrl);
  provider = await startTestProvider();
  await db.pricingSetting.create({ data: { markup: '1.5', usdMyrRate: '4' } });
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
  await db.$executeRaw`TRUNCATE "Order", "OutboxEvent", "IntegrationToken" CASCADE`;
  await db.providerProduct.update({ where: { id: productId }, data: { netPriceUsd: '2.88' } });
  await Promise.all([valkey.flushdb(), provider.reset()]);
  worker = await startTestWorker();
  purchases = worker.app.get(PurchaseService);
  client = worker.app.get(ProviderClient);
  now = Date.now();
  vi.spyOn(worker.app.get(Clock), 'now').mockImplementation(async () => new Date(now));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await worker?.close();
});

const later = (ms: number) => (now += ms);
const intake = () => testApp.app.get(OrderIntakeService);

let orderNumber = 0;
/** A paid order, as the marketplace reports it. */
const paidOrder = (quantity = 1): NormalisedOrder => ({
  channel: 'SHOPEE',
  externalOrderId: `BUY${++orderNumber}`,
  paymentState: 'PAID',
  buyerName: null,
  buyerEmail: null,
  orderedAt: new Date(),
  paidAt: new Date(),
  items: [{ externalLineId: '1', sku, title: '', unitPriceMyr: money('17.28'), quantity }],
});

/** Takes in a paid order. The purchases are in the order of their numbers. */
async function sell(quantity = 1) {
  const order = paidOrder(quantity);
  const { orderId } = await intake().upsert(order);
  const bought = await db.esimPurchase.findMany({
    where: { unit: { orderItem: { orderId } } },
    orderBy: { unit: { unitIndex: 'asc' } },
  });
  const cancel = () => intake().upsert({ ...order, paymentState: 'CANCELLED' });
  return { orderId, purchases: bought, purchase: bought[0]!, unitId: bought[0]!.unitId, cancel };
}

const state = async (purchaseId: string) => {
  const { unit, ...purchase } = await db.esimPurchase.findUniqueOrThrow({
    where: { id: purchaseId },
    include: { unit: { include: { orderItem: { include: { order: true } } } } },
  });
  return { purchase, unit, order: unit.orderItem.order };
};
const eventCount = (type: string, entityId: string) =>
  db.outboxEvent.count({ where: { type, entityId } });
const hold = (unitId: string, deliveryHold = true) =>
  db.esimUnit.update({ where: { id: unitId }, data: { deliveryHold } });
const sends = () => vi.spyOn(client, 'createOrder');
const muteLogger = () => vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});

/** Runs `submit`, which has to ask for another run, and returns after how long. */
async function submitAgainIn(purchaseId: string): Promise<number> {
  const error: unknown = await purchases.submit(purchaseId).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(RetryLater);
  return (error as RetryLater).delayMs;
}

/** The first send has reached the provider or not, and nobody here knows which. */
async function sendWithUnknownOutcome(purchaseId: string, arrived: boolean) {
  await provider.scenario('create', arrived ? 'timeout_after_accept' : 'fail:2000');
  await submitAgainIn(purchaseId);
  expect(await provider.orders()).toHaveLength(arrived ? 1 : 0);
}

it("the clock shows the database's time", async () => {
  const time = await new Clock().now(db);
  const [row] = await db.$queryRaw<{ ms: number }[]>`
    SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`;
  expect(row!.ms - time.getTime()).toBeGreaterThanOrEqual(0);
  expect(row!.ms - time.getTime()).toBeLessThan(5 * SECOND);
});

describe('submit', () => {
  it('buys the eSIM and waits for the webhook', async () => {
    const { purchase, unitId, orderId } = await sell();
    await purchases.submit(purchase.id);

    const [bought, ...others] = await provider.orders();
    expect(others).toEqual([]);
    expect(bought).toMatchObject({
      channelOrderNo: purchase.channelOrderNo,
      idempotencyKey: purchase.idempotencyKey,
      productCode: PRODUCT_CODE,
    });
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({
      status: 'SUBMITTED',
      providerOrderNo: bought!.orderNo,
      sendCount: 1,
      submittedAt: new Date(now),
      lastSentAt: new Date(now),
      resolvedAt: null,
      failureCode: null,
    });
    expect(after.unit).toMatchObject({ id: unitId, status: 'PURCHASING' });
    expect(after.order).toMatchObject({ id: orderId, status: 'PROCESSING' });
  });

  it('makes one order when five run at once', async () => {
    const { purchase } = await sell();
    await Promise.all(Array.from({ length: 5 }, () => purchases.submit(purchase.id)));

    const orders = await provider.orders();
    expect(orders).toHaveLength(1);
    expect((await state(purchase.id)).purchase).toMatchObject({
      status: 'SUBMITTED',
      providerOrderNo: orders[0]!.orderNo,
    });
  });

  it('holds no transaction open during the call', async () => {
    const { purchase, unitId, orderId } = await sell();
    sends().mockImplementationOnce(async () => {
      await db.$queryRaw`
        SELECT 1 FROM "Order" o, "EsimUnit" u, "EsimPurchase" p
        WHERE o.id = ${orderId}::uuid AND u.id = ${unitId}::uuid AND p.id = ${purchase.id}::uuid
        FOR UPDATE NOWAIT`;
      return { kind: 'ACCEPTED', providerOrderNo: 'PV-1' };
    });
    await purchases.submit(purchase.id);
    expect((await state(purchase.id)).purchase.providerOrderNo).toBe('PV-1');
  });

  it('sends the same key again after a timeout', async () => {
    const { purchase } = await sell();
    const createOrder = sends();
    await sendWithUnknownOutcome(purchase.id, true);
    const firstSent = new Date(now);
    later(5 * SECOND);
    await purchases.submit(purchase.id);

    expect(createOrder.mock.calls.map(([order]) => order.idempotencyKey)).toEqual([
      purchase.idempotencyKey,
      purchase.idempotencyKey,
    ]);
    const orders = await provider.orders();
    expect(orders).toHaveLength(1);
    expect((await state(purchase.id)).purchase).toMatchObject({
      providerOrderNo: orders[0]!.orderNo,
      sendCount: 2,
      submittedAt: firstSent,
      lastSentAt: new Date(now),
    });
  });

  it.each(['fail:2000', 'rate_limited', 'fail:5000', 'fail:9999'])(
    'tries again after %s',
    async (behaviour) => {
      const { purchase } = await sell();
      await provider.scenario('create', behaviour);
      await submitAgainIn(purchase.id);
      const after = await state(purchase.id);
      expect(after.purchase).toMatchObject({ status: 'SUBMITTED', failureCode: null });
      expect(after.unit.status).toBe('PURCHASING');

      await purchases.submit(purchase.id);
      expect(await provider.orders()).toHaveLength(1);
    },
  );

  it('waits longer each time, from 5 seconds to 5 minutes', async () => {
    const { purchase } = await sell();
    const delayAfter = async (sendCount: number, random: number) => {
      vi.spyOn(Math, 'random').mockReturnValue(random);
      sends().mockResolvedValueOnce({ kind: 'RETRY', reason: 'test' });
      await db.esimPurchase.update({ where: { id: purchase.id }, data: { sendCount } });
      return submitAgainIn(purchase.id);
    };
    expect(await delayAfter(0, 0)).toBe(5 * SECOND);
    expect(await delayAfter(1, 0)).toBe(10 * SECOND);
    expect(await delayAfter(2, 0)).toBe(20 * SECOND);
    const capped = await delayAfter(500, 0);
    expect(capped).toBeGreaterThan(4 * MINUTE);
    const longest = await delayAfter(500, 1);
    expect(longest).toBeGreaterThan(capped);
    expect(longest).toBeLessThanOrEqual(5 * MINUTE);
  });

  it.each(['4001', '4009', '4010', '4013', '5013'])(
    'fails for good when the only send is refused with %s',
    async (code) => {
      muteLogger();
      const { purchase, orderId } = await sell(2);
      await db.outboxEvent.deleteMany();
      await provider.scenario('create', `fail:${code}`);
      await purchases.submit(purchase.id);

      const after = await state(purchase.id);
      expect(after.purchase).toMatchObject({
        status: 'FAILED',
        failureCode: code,
        resolvedAt: new Date(now),
      });
      expect(after.unit.status).toBe('FAILED');
      expect(after.order).toMatchObject({
        status: 'NEEDS_ATTENTION',
        attentionReason: 'PURCHASE_FAILED',
      });
      expect(await db.outboxEvent.findMany()).toMatchObject([
        { type: 'finance.stale', entityId: orderId },
      ]);
      await purchases.submit(purchase.id);
      expect(await provider.orders()).toEqual([]);
    },
  );

  it.each(['CANCELLED', 'REFUNDED'] as const)(
    'leaves a unit %s that became so during a refused call',
    async (status) => {
      muteLogger();
      const { purchase, unitId } = await sell();
      sends().mockImplementationOnce(async () => {
        await db.esimUnit.update({ where: { id: unitId }, data: { status } });
        return { kind: 'FAILED', code: '4010' };
      });
      await purchases.submit(purchase.id);
      const after = await state(purchase.id);
      expect(after.purchase.status).toBe('FAILED');
      expect(after.unit.status).toBe(status);
    },
  );

  it('saves all of a failure or nothing', async () => {
    const { purchase } = await sell();
    await provider.scenario('create', 'fail:4010');
    vi.spyOn(worker.app.get(OutboxService), 'add').mockRejectedValueOnce(new Error('crash'));
    await expect(purchases.submit(purchase.id)).rejects.toThrow('crash');
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({ status: 'SUBMITTED', failureCode: null });
    expect(after.unit.status).toBe('PURCHASING');
    expect(after.order.attentionReason).toBeNull();
  });

  it('ends quietly without a purchase to make', async () => {
    const createOrder = sends();
    await purchases.submit(UNKNOWN_ID);
    const { purchase } = await sell();
    for (const status of ['SUCCEEDED', 'FAILED', 'SURPLUS', 'CANCELLED'] as const) {
      // eslint-disable-next-line no-await-in-loop -- one state after another
      await db.esimPurchase.update({ where: { id: purchase.id }, data: { status } });
      // eslint-disable-next-line no-await-in-loop
      await purchases.submit(purchase.id);
    }
    expect(createOrder).not.toHaveBeenCalled();
    expect((await state(purchase.id)).unit.status).toBe('PENDING');
  });

  it('sends nothing more once accepted', async () => {
    const { purchase } = await sell();
    const createOrder = sends();
    await purchases.submit(purchase.id);
    await purchases.submit(purchase.id);
    expect(createOrder).toHaveBeenCalledTimes(1);
  });

  it('never sends for a unit on hold, until the hold ends', async () => {
    const { purchase, unitId } = await sell();
    await hold(unitId);
    await purchases.submit(purchase.id);
    expect(await provider.orders()).toEqual([]);
    expect((await state(purchase.id)).purchase).toMatchObject({ status: 'CREATED', sendCount: 0 });

    await hold(unitId, false);
    await purchases.submit(purchase.id);
    expect(await provider.orders()).toHaveLength(1);
  });

  it.each([
    ['ISSUED', 1],
    ['CANCELLED', 0],
  ] as const)('sends nothing for a unit that is %s, with %i warnings', async (status, warnings) => {
    const { purchase, unitId } = await sell();
    await db.esimUnit.update({ where: { id: unitId }, data: { status } });
    const warn = muteLogger();
    await purchases.submit(purchase.id);
    expect(warn).toHaveBeenCalledTimes(warnings);
    expect(await provider.orders()).toEqual([]);
  });

  it('never sends for a cancelled order', async () => {
    const { purchase, cancel } = await sell();
    await cancel();
    await purchases.submit(purchase.id);
    expect(await provider.orders()).toEqual([]);
    expect((await state(purchase.id)).purchase.status).toBe('CANCELLED');
  });

  it('claims or cancels, never both, when both come at once', async () => {
    const sold = await Promise.all(Array.from({ length: 10 }, () => sell()));
    await Promise.all(
      sold.flatMap(({ purchase, cancel }) => [purchases.submit(purchase.id), cancel()]),
    );
    const ordered = new Set((await provider.orders()).map((order) => order.channelOrderNo));
    const after = await Promise.all(sold.map(({ purchase }) => state(purchase.id)));
    for (const { purchase, unit } of after) {
      const isBought = ordered.has(purchase.channelOrderNo);
      expect([purchase.status, unit.status, unit.deliveryHold]).toEqual(
        isBought ? ['SUBMITTED', 'PURCHASING', true] : ['CANCELLED', 'CANCELLED', false],
      );
    }
  });
});

describe('a send that comes late', () => {
  it('is not made after the deadline, and counts as sent', async () => {
    const { purchase } = await sell();
    const clock = worker.app.get(Clock);
    const createOrder = client.createOrder.bind(client);
    sends().mockImplementationOnce((order, deadline) => {
      // The process froze between the claim and the call.
      vi.spyOn(clock, 'monotonic').mockReturnValue(performance.now() + 61 * SECOND);
      return createOrder(order, deadline);
    });
    expect(await submitAgainIn(purchase.id)).toBeGreaterThanOrEqual(5 * SECOND);
    vi.mocked(clock.monotonic).mockRestore();
    expect(await provider.orders()).toEqual([]);
    expect((await state(purchase.id)).purchase).toMatchObject({ status: 'SUBMITTED', sendCount: 1 });

    // So a refusal of the next send isn't final.
    await provider.scenario('create', 'fail:4010');
    await submitAgainIn(purchase.id);
    expect((await state(purchase.id)).purchase).toMatchObject({
      status: 'SUBMITTED',
      failureCode: '4010',
    });
  });

  it('has 60 seconds from before the claim is saved', async () => {
    const { purchase } = await sell();
    const createOrder = sends();
    const before = performance.now();
    await purchases.submit(purchase.id);
    const { invocationCallOrder, calls } = createOrder.mock;
    expect(invocationCallOrder).toHaveLength(1);
    const deadline = calls[0]![1];
    expect(deadline).toBeGreaterThanOrEqual(before + 60 * SECOND);
    expect(deadline).toBeLessThan(performance.now() + 60 * SECOND);
  });
});

describe('a resend more than an hour after the last send', () => {
  const sentLongAgo = async (arrived: boolean) => {
    const sold = await sell();
    await sendWithUnknownOutcome(sold.purchase.id, arrived);
    later(60 * MINUTE + 1);
    return { ...sold, createOrder: sends() };
  };

  it('is not made if the provider has the order', async () => {
    const { purchase, createOrder } = await sentLongAgo(true);
    await purchases.submit(purchase.id);
    expect(createOrder).not.toHaveBeenCalled();
    expect((await state(purchase.id)).purchase).toMatchObject({
      status: 'SUBMITTED',
      providerOrderNo: (await provider.orders())[0]!.orderNo,
      sendCount: 1,
    });
  });

  it('is made with the same key if the provider has no such order', async () => {
    const { purchase, createOrder } = await sentLongAgo(false);
    const findOrder = vi.spyOn(client, 'findOrder');
    await purchases.submit(purchase.id);
    expect(findOrder).toHaveBeenCalledTimes(1);
    expect(createOrder).toHaveBeenCalledTimes(1);
    expect(await provider.orders()).toMatchObject([{ idempotencyKey: purchase.idempotencyKey }]);
    expect((await state(purchase.id)).purchase).toMatchObject({
      sendCount: 2,
      lastSentAt: new Date(now),
    });
  });

  it('waits while the lookup fails', async () => {
    const { purchase, createOrder } = await sentLongAgo(false);
    await provider.scenario('orders', 'fail:2000');
    expect(await submitAgainIn(purchase.id)).toBe(MINUTE);
    expect(createOrder).not.toHaveBeenCalled();
    expect((await state(purchase.id)).purchase.sendCount).toBe(1);
  });

  it('is not made if the unit was put on hold during the lookup', async () => {
    const { purchase, unitId, createOrder } = await sentLongAgo(false);
    vi.spyOn(client, 'findOrder').mockImplementationOnce(async () => {
      await hold(unitId);
      return null;
    });
    muteLogger();
    await purchases.submit(purchase.id);
    expect(createOrder).not.toHaveBeenCalled();
    expect((await state(purchase.id)).purchase.status).toBe('FAILED');
  });

  it('needs no lookup up to an hour', async () => {
    const { purchase } = await sell();
    await sendWithUnknownOutcome(purchase.id, false);
    later(60 * MINUTE);
    const findOrder = vi.spyOn(client, 'findOrder');
    await purchases.submit(purchase.id);
    expect(findOrder).not.toHaveBeenCalled();
    expect(await provider.orders()).toHaveLength(1);
  });
});

describe('an order found after its purchase was marked as failed', () => {
  const LATE = 'PURCHASE_FAILED,LATE_PURCHASE';
  /** Marks the purchase as failed, as another worker would. */
  const failNow = async (purchaseId: string) => {
    vi.spyOn(client, 'findOrder').mockResolvedValueOnce(null);
    await db.esimPurchase.update({ where: { id: purchaseId }, data: { failureCode: '4010' } });
    later(10 * MINUTE);
    await purchases.submit(purchaseId);
    expect((await state(purchaseId)).purchase.status).toBe('FAILED');
  };
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    muteLogger();
    error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  it('is saved and flagged when a late reply says so, and blocks a new attempt', async () => {
    const { purchase, unitId } = await sell();
    const createOrder = client.createOrder.bind(client);
    sends().mockImplementationOnce(async (order, deadline) => {
      const reply = await createOrder(order, deadline);
      await failNow(purchase.id);
      return reply;
    });
    await purchases.submit(purchase.id);

    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({
      status: 'FAILED',
      failureCode: '4010',
      providerOrderNo: (await provider.orders())[0]!.orderNo,
    });
    expect(after.order).toMatchObject({ status: 'NEEDS_ATTENTION', attentionReason: LATE });
    expect(error).toHaveBeenCalledTimes(1);
    await expect(purchases.retryFailed(unitId, STAFF)).rejects.toMatchObject({
      code: 'ALREADY_BOUGHT',
    });
    expect(await db.esimPurchase.count()).toBe(1);
  });

  it('is saved and flagged when one job finds it while another marks the failure', async () => {
    const { purchase } = await sell();
    await sendWithUnknownOutcome(purchase.id, true);
    await db.esimPurchase.update({ where: { id: purchase.id }, data: { failureCode: '4010' } });
    const findOrder = client.findOrder.bind(client);
    vi.spyOn(client, 'findOrder').mockImplementationOnce(async (channelOrderNo) => {
      const found = await findOrder(channelOrderNo);
      await failNow(purchase.id);
      return found;
    });
    await purchases.submit(purchase.id);
    const after = await state(purchase.id);
    expect(after.purchase.providerOrderNo).toBe((await provider.orders())[0]!.orderNo);
    expect(after.order.attentionReason).toBe(LATE);
  });

  it('is never lost, whichever of the two saves first', async () => {
    const sold = await Promise.all(Array.from({ length: 10 }, () => sell()));
    await provider.scenario('create', 'timeout_after_accept', 10);
    await Promise.all(sold.map(({ purchase }) => submitAgainIn(purchase.id)));
    await db.esimPurchase.updateMany({ data: { failureCode: '4010' } });
    later(10 * MINUTE);
    const findOrder = client.findOrder.bind(client);
    const looked = new Set<string>();
    vi.spyOn(client, 'findOrder').mockImplementation(async (channelOrderNo) => {
      const isSecond = looked.has(channelOrderNo);
      looked.add(channelOrderNo);
      const found = await findOrder(channelOrderNo);
      return isSecond ? null : found;
    });
    await Promise.allSettled(
      sold.flatMap(({ purchase }) => [purchases.submit(purchase.id), purchases.submit(purchase.id)]),
    );
    const after = await Promise.all(sold.map(({ purchase }) => state(purchase.id)));
    for (const { purchase, order } of after) {
      expect(purchase.providerOrderNo).not.toBeNull();
      expect([purchase.status, order.attentionReason]).toEqual(
        purchase.status === 'FAILED' ? ['FAILED', LATE] : ['SUBMITTED', null],
      );
    }
  });

  it('is not flagged when the provider itself shows it as failed', async () => {
    const { purchase } = await sell();
    await sendWithUnknownOutcome(purchase.id, true);
    await db.esimPurchase.update({ where: { id: purchase.id }, data: { failureCode: '4010' } });
    const { channelOrderNo } = purchase;
    vi.spyOn(client, 'findOrder').mockImplementationOnce(async () => {
      await failNow(purchase.id);
      return { orderNo: 'PV-1', channelOrderNo, orderStatus: 'NOTACTIVE', profileStatus: 'failed' };
    });
    await purchases.submit(purchase.id);
    const after = await state(purchase.id);
    expect(after.purchase.providerOrderNo).toBe('PV-1');
    expect(after.order.attentionReason).toBe('PURCHASE_FAILED');
  });
});

describe('a webhook that comes before the reply', () => {
  const resolveDuringCall = (
    purchaseId: string,
    data: { status: 'SUCCEEDED' | 'FAILED'; failureCode?: string; providerOrderNo?: string },
    reply: Awaited<ReturnType<ProviderClient['createOrder']>>,
  ) =>
    sends().mockImplementationOnce(async () => {
      await db.esimPurchase.update({ where: { id: purchaseId }, data });
      return reply;
    });

  it.each([
    [{ status: 'SUCCEEDED' }],
    [{ status: 'FAILED', failureCode: '5044' }],
  ] as const)('keeps %o when the reply is a yes, and adds the order number', async (data) => {
    const error = vi.spyOn(Logger.prototype, 'error');
    const { purchase } = await sell();
    resolveDuringCall(purchase.id, data, { kind: 'ACCEPTED', providerOrderNo: 'PV-1' });
    await purchases.submit(purchase.id);
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({ ...data, providerOrderNo: 'PV-1' });
    expect(after.order.attentionReason).toBeNull();
    expect(error).not.toHaveBeenCalled();
  });

  it('raises no alarm when it reported a refusal code itself', async () => {
    const error = vi.spyOn(Logger.prototype, 'error');
    const { purchase } = await sell();
    const data = { status: 'FAILED', failureCode: '4010', providerOrderNo: 'PV-1' } as const;
    resolveDuringCall(purchase.id, data, { kind: 'ACCEPTED', providerOrderNo: 'PV-1' });
    await purchases.submit(purchase.id);
    expect((await state(purchase.id)).order.attentionReason).toBeNull();
    expect(error).not.toHaveBeenCalled();
  });

  it('keeps the order number it saved', async () => {
    const { purchase } = await sell();
    const data = { status: 'SUCCEEDED', providerOrderNo: 'PV-WEBHOOK' } as const;
    resolveDuringCall(purchase.id, data, { kind: 'ACCEPTED', providerOrderNo: 'PV-REPLY' });
    await purchases.submit(purchase.id);
    expect((await state(purchase.id)).purchase).toMatchObject(data);
  });

  it('keeps a success when the reply is a refusal', async () => {
    const { purchase } = await sell();
    const data = { status: 'SUCCEEDED', providerOrderNo: 'PV-1' } as const;
    resolveDuringCall(purchase.id, data, { kind: 'FAILED', code: '4010' });
    await purchases.submit(purchase.id);
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({ ...data, failureCode: null });
    expect(after.order.attentionReason).toBeNull();
  });
});

describe('a refusal after an earlier send', () => {
  it('takes the order that the timed-out call made', async () => {
    const { purchase } = await sell();
    await sendWithUnknownOutcome(purchase.id, true);
    await provider.scenario('create', 'fail:4010');
    await purchases.submit(purchase.id);

    const orders = await provider.orders();
    expect(orders).toHaveLength(1);
    expect((await state(purchase.id)).purchase).toMatchObject({
      status: 'SUBMITTED',
      providerOrderNo: orders[0]!.orderNo,
      failureCode: null,
    });
  });

  it('fails only after 10 minutes without the order, and sends nothing meanwhile', async () => {
    muteLogger();
    const { purchase } = await sell();
    const createOrder = sends();
    await sendWithUnknownOutcome(purchase.id, false);
    await provider.scenario('create', 'fail:4010');
    expect(await submitAgainIn(purchase.id)).toBe(MINUTE);
    const pending = await state(purchase.id);
    expect(pending.purchase).toMatchObject({ status: 'SUBMITTED', failureCode: '4010' });
    expect(pending.unit.status).toBe('PURCHASING');
    expect(pending.order.attentionReason).toBeNull();

    later(10 * MINUTE - 1);
    expect(await submitAgainIn(purchase.id)).toBe(MINUTE);
    expect((await state(purchase.id)).purchase.status).toBe('SUBMITTED');

    later(1);
    await purchases.submit(purchase.id);
    const failed = await state(purchase.id);
    expect(failed.purchase).toMatchObject({ status: 'FAILED', failureCode: '4010' });
    expect(failed.unit.status).toBe('FAILED');
    expect(failed.order.attentionReason).toBe('PURCHASE_FAILED');
    expect(createOrder).toHaveBeenCalledTimes(2);
    expect(await provider.orders()).toEqual([]);
  });

  it('takes no lookup error for "not found", however late', async () => {
    muteLogger();
    const { purchase } = await sell();
    await sendWithUnknownOutcome(purchase.id, true);
    await provider.scenario('create', 'fail:4010');
    await provider.scenario('orders', 'fail:2000', 2);
    expect(await submitAgainIn(purchase.id)).toBe(MINUTE);
    later(60 * MINUTE);
    expect(await submitAgainIn(purchase.id)).toBe(MINUTE);
    expect((await state(purchase.id)).purchase).toMatchObject({
      status: 'SUBMITTED',
      failureCode: '4010',
    });

    await purchases.submit(purchase.id);
    expect((await state(purchase.id)).purchase).toMatchObject({
      providerOrderNo: (await provider.orders())[0]!.orderNo,
      failureCode: null,
    });
  });

  it('is not final when another send started during the first call', async () => {
    const { purchase } = await sell();
    sends().mockImplementationOnce(async () => {
      await purchases.submit(purchase.id);
      return { kind: 'FAILED', code: '4010' };
    });
    await purchases.submit(purchase.id);
    const orders = await provider.orders();
    expect(orders).toHaveLength(1);
    expect((await state(purchase.id)).purchase).toMatchObject({
      status: 'SUBMITTED',
      providerOrderNo: orders[0]!.orderNo,
      failureCode: null,
    });
  });
});

describe('a unit held after a send with an unknown outcome', () => {
  const ways = {
    'put on hold': ({ unitId }: Awaited<ReturnType<typeof sell>>) => hold(unitId),
    'cancelled with its order': ({ cancel }: Awaited<ReturnType<typeof sell>>) => cancel(),
  };

  it.each(Object.entries(ways))('is looked up, not sent again, when %s', async (_, stop) => {
    const sold = await sell();
    const { purchase } = sold;
    const createOrder = sends();
    createOrder.mockImplementationOnce(async (order, deadline) => {
      await stop(sold);
      createOrder.mockRestore();
      return client.createOrder(order, deadline);
    });
    await provider.scenario('create', 'timeout_after_accept');
    await submitAgainIn(purchase.id);

    const again = sends();
    await purchases.submit(purchase.id);
    expect(again).not.toHaveBeenCalled();
    const orders = await provider.orders();
    expect(orders).toHaveLength(1);
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({
      status: 'SUBMITTED',
      providerOrderNo: orders[0]!.orderNo,
    });
    expect(after.unit).toMatchObject({ status: 'PURCHASING', deliveryHold: true });
  });

  it.each(Object.entries(ways))('fails after 10 minutes without the order, when %s', async (_, stop) => {
    muteLogger();
    const sold = await sell();
    const { purchase } = sold;
    await sendWithUnknownOutcome(purchase.id, false);
    await stop(sold);
    const createOrder = sends();
    expect(await submitAgainIn(purchase.id)).toBe(MINUTE);
    later(10 * MINUTE);
    await purchases.submit(purchase.id);

    expect(createOrder).not.toHaveBeenCalled();
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({ status: 'FAILED', failureCode: 'NOT_FOUND' });
    expect(after.unit).toMatchObject({ status: 'FAILED', deliveryHold: true });
    expect(await provider.orders()).toEqual([]);
  });

  it('saves the order number when the reply is a yes', async () => {
    const { purchase, unitId } = await sell();
    sends().mockImplementationOnce(async () => {
      await hold(unitId);
      return { kind: 'ACCEPTED', providerOrderNo: 'PV-1' };
    });
    await purchases.submit(purchase.id);
    const after = await state(purchase.id);
    expect(after.purchase).toMatchObject({ status: 'SUBMITTED', providerOrderNo: 'PV-1' });
    expect(after.unit).toMatchObject({ status: 'PURCHASING', deliveryHold: true });
  });

  it('does not fail when the hold ended and it was sent again during the lookup', async () => {
    const { purchase, unitId } = await sell();
    await sendWithUnknownOutcome(purchase.id, false);
    await hold(unitId);
    later(10 * MINUTE);
    vi.spyOn(client, 'findOrder').mockImplementationOnce(async () => {
      await hold(unitId, false);
      await provider.scenario('create', 'timeout_after_accept');
      await submitAgainIn(purchase.id);
      return null;
    });
    await submitAgainIn(purchase.id);
    expect((await state(purchase.id)).purchase.status).toBe('SUBMITTED');
    await purchases.submit(purchase.id);
    expect(await provider.orders()).toHaveLength(1);
  });
});

describe('a crash', () => {
  const crash = () => Promise.reject(new Error('crash'));

  it('after claiming and before sending leads to one order', async () => {
    const { purchase } = await sell();
    sends().mockImplementationOnce(crash);
    await expect(purchases.submit(purchase.id)).rejects.toThrow('crash');
    expect((await state(purchase.id)).purchase).toMatchObject({ status: 'SUBMITTED', sendCount: 1 });
    expect(await provider.orders()).toEqual([]);

    await purchases.submit(purchase.id);
    expect(await provider.orders()).toMatchObject([{ idempotencyKey: purchase.idempotencyKey }]);
  });

  it('after sending and before saving leads to one order', async () => {
    const { purchase } = await sell();
    const createOrder = sends();
    createOrder.mockImplementationOnce(async (order, deadline) => {
      createOrder.mockRestore();
      await client.createOrder(order, deadline);
      return crash();
    });
    await expect(purchases.submit(purchase.id)).rejects.toThrow('crash');
    expect(await provider.orders()).toHaveLength(1);
    expect((await state(purchase.id)).purchase.providerOrderNo).toBeNull();

    await purchases.submit(purchase.id);
    const orders = await provider.orders();
    expect(orders).toHaveLength(1);
    expect((await state(purchase.id)).purchase.providerOrderNo).toBe(orders[0]!.orderNo);
  });

  it('that also loses Valkey is made good by the sweep', async () => {
    const { purchase } = await sell();
    await worker.relay.runOnce();
    sends().mockImplementationOnce(crash);
    await expect(purchases.submit(purchase.id)).rejects.toThrow('crash');
    await valkey.flushdb();

    later(9 * MINUTE);
    expect(await worker.app.get(Sweeper).runOnce()).toMatchObject({ purchases: 0 });
    later(2 * MINUTE);
    expect(await worker.app.get(Sweeper).runOnce()).toMatchObject({ purchases: 1 });
    await runPurchaseJobs();
    expect(await provider.orders()).toMatchObject([{ idempotencyKey: purchase.idempotencyKey }]);
  });
});

/** Other types have no handler yet, and their jobs would fail. */
async function runPurchaseJobs(timeoutMs?: number) {
  await db.outboxEvent.deleteMany({ where: { type: { not: 'purchase.requested' } } });
  await worker.runAllJobs({ timeoutMs });
  expect(await worker.failedJobs()).toEqual([]);
}

/** The same numbers from 0 to 1 for the same seed (mulberry32). */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

describe('purchase jobs', () => {
  it('buy 100 units exactly once each, through random timeouts', async ({ onTestFailed }) => {
    // Set PURCHASE_TEST_SEED to repeat a failed run.
    const seed = Number(process.env.PURCHASE_TEST_SEED ?? Date.now() % 2 ** 32);
    onTestFailed(() => console.error(`PURCHASE_TEST_SEED=${seed}`));
    const random = seededRandom(seed);
    const sold = await sell(100);
    const behaviours = ['timeout_after_accept', 'fail:2000', 'rate_limited', 'success', 'success'];
    const chosen = Array.from(
      { length: 150 },
      () => behaviours[Math.floor(random() * behaviours.length)]!,
    );
    for (const behaviour of chosen) {
      // eslint-disable-next-line no-await-in-loop -- the mock plays them in this order
      await provider.scenario('create', behaviour);
    }
    await runPurchaseJobs(60_000);

    const orders = await provider.orders();
    expect(orders).toHaveLength(100);
    const saved = await db.esimPurchase.findMany();
    const numbers = (rows: { channelOrderNo: string; orderNo: string | null }[]) =>
      rows.map((row) => `${row.channelOrderNo} ${row.orderNo}`).sort();
    expect(
      numbers(saved.map((row) => ({ ...row, orderNo: row.providerOrderNo }))),
    ).toEqual(numbers(orders));
    expect(saved.map((row) => row.idempotencyKey).sort()).toEqual(
      sold.purchases.map((row) => row.idempotencyKey).sort(),
    );
  }, 90_000);

  it('do not use up their tries on unknown outcomes', async () => {
    await sell();
    await provider.scenario('create', 'fail:2000', 12);
    await runPurchaseJobs();
    expect(await provider.orders()).toHaveLength(1);
  });

  const sellWithTwoEvents = async () => {
    const sold = await sell();
    const entityId = sold.purchase.id;
    await db.runInTransaction((tx) =>
      worker.app.get(OutboxService).add(tx, [{ type: 'purchase.requested', entityId }]),
    );
    const [first, second] = await db.outboxEvent.findMany({
      where: { type: 'purchase.requested' },
      orderBy: { id: 'asc' },
    });
    const run = (eventId: string) => worker.handlers.handle('purchase.requested', entityId, eventId);
    return { ...sold, runOlder: () => run(first!.id), runNewer: () => run(second!.id) };
  };

  it('leave the waiting to the newest one', async () => {
    const { runOlder, runNewer } = await sellWithTwoEvents();
    await provider.scenario('create', 'fail:2000', 2);
    await runOlder();
    await expect(runNewer()).rejects.toBeInstanceOf(RetryLater);
  });

  it('are brought back by the sweep when the newer one had already ended', async () => {
    const { purchase, unitId, runOlder, runNewer } = await sellWithTwoEvents();
    await hold(unitId);
    await runNewer();
    await hold(unitId, false);
    await provider.scenario('create', 'fail:2000');
    await runOlder();
    expect((await state(purchase.id)).purchase.status).toBe('SUBMITTED');

    await db.outboxEvent.updateMany({ data: { publishedAt: new Date() } });
    later(11 * MINUTE);
    expect(await worker.app.get(Sweeper).runOnce()).toMatchObject({ purchases: 1 });
    await runPurchaseJobs();
    expect(await provider.orders()).toHaveLength(1);
  });

  it('wait as asked when the database fails during the check for a newer one', async () => {
    const { runNewer } = await sellWithTwoEvents();
    await provider.scenario('create', 'fail:2000');
    const workerDb = worker.app.get(PrismaService);
    vi.spyOn(workerDb.outboxEvent, 'findFirst').mockRejectedValueOnce(new Error('connection lost'));
    await expect(runNewer()).rejects.toBeInstanceOf(RetryLater);
  });
});

describe('the purchase sweep', () => {
  const sweep = async () => {
    await db.outboxEvent.deleteMany({ where: { publishedAt: null } });
    await worker.app.get(Sweeper).runOnce();
    const added = await db.outboxEvent.findMany({ where: { publishedAt: null } });
    return added.map((event) => `${event.type} ${event.entityId}`).sort();
  };

  it('finds what is unfinished, and nothing else', async () => {
    const add = async (
      purchase: Parameters<typeof createPurchase>[2],
      unit: { status?: 'PENDING' | 'PURCHASING' | 'CANCELLED'; deliveryHold?: boolean } = {},
    ) => {
      const order = await createOrder(db, { productId, paidAt: new Date() });
      const unitId = order.units[0]!.id;
      await db.esimUnit.update({ where: { id: unitId }, data: unit });
      return (await createPurchase(db, unitId, purchase)).id;
    };
    const due = [
      await add({ status: 'CREATED' }),
      await add({ status: 'SUBMITTED' }, { status: 'PURCHASING' }),
      await add({ status: 'SUBMITTED', failureCode: '4010' }, { status: 'PURCHASING' }),
      await add({ status: 'SUBMITTED' }, { status: 'PURCHASING', deliveryHold: true }),
    ];
    await add({ status: 'CREATED' }, { deliveryHold: true });
    await add({ status: 'CREATED' }, { status: 'CANCELLED' });
    await add({ status: 'SUBMITTED', providerOrderNo: 'PV-1' }, { status: 'PURCHASING' });
    await add({ status: 'SUCCEEDED' });
    await add({ status: 'FAILED' });
    await add({ status: 'CANCELLED' });

    expect(await sweep()).toEqual(due.map((id) => `purchase.requested ${id}`).sort());
  });

  it('leaves a purchase alone for 10 minutes after its last event', async () => {
    const { purchase } = await sell();
    await worker.relay.runOnce();
    expect(await sweep()).toEqual([]);
    later(11 * MINUTE);
    expect(await sweep()).toEqual([`purchase.requested ${purchase.id}`]);
  });

  it('never buys units that were held because the paid contents differ', async () => {
    const order = paidOrder(2);
    const { orderId } = await intake().upsert({ ...order, paymentState: 'UNPAID', paidAt: null });
    await db.refund.create({ data: { orderId, channel: 'SHOPEE', reason: 'test' } });
    await intake().upsert({ ...order, items: [{ ...order.items[0]!, quantity: 1 }] });
    expect(await db.esimUnit.findMany({ select: { status: true, deliveryHold: true } })).toEqual([
      { status: 'PENDING', deliveryHold: true },
      { status: 'PENDING', deliveryHold: true },
    ]);

    later(60 * MINUTE);
    expect(await sweep()).toEqual([]);
    await db.esimUnit.updateMany({ data: { deliveryHold: false } });
    expect(await sweep()).toEqual([]);
    expect(await provider.orders()).toEqual([]);
  });
});

describe('retryFailed', () => {
  beforeEach(() => {
    muteLogger();
  });

  const failFirst = async (quantity = 1) => {
    const sold = await sell(quantity);
    await provider.scenario('create', 'fail:4010');
    await purchases.submit(sold.purchase.id);
    await db.outboxEvent.deleteMany();
    return sold;
  };
  const refusedWith = (code: string) => expect.objectContaining({ name: 'RetryRefusedError', code });

  it('creates the next attempt, which is then bought', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    const { purchase, unitId } = await failFirst();
    await db.providerProduct.update({ where: { id: productId }, data: { netPriceUsd: '3.10' } });
    const id = await purchases.retryFailed(unitId, STAFF);

    const { purchase: next, unit, order } = await state(id);
    expect(next).toMatchObject({
      unitId,
      attemptNo: 2,
      status: 'CREATED',
      sendCount: 0,
      channelOrderNo: purchase.channelOrderNo.replace(/-A1$/, '-A2'),
    });
    expect(next.channelOrderNo).toMatch(/-A2$/);
    expect(next.costUsd.toFixed(2)).toBe('3.10');
    expect(next.idempotencyKey).not.toBe(purchase.idempotencyKey);
    expect(unit.status).toBe('PENDING');
    expect(order).toMatchObject({ status: 'PROCESSING', attentionReason: null });
    expect(await eventCount('purchase.requested', id)).toBe(1);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: STAFF, unitId, purchaseId: id }),
      expect.any(String),
    );

    // A late job of the failed attempt must not touch the unit.
    await purchases.submit(purchase.id);
    expect((await state(id)).unit.status).toBe('PENDING');

    await purchases.submit(id);
    expect(await provider.orders()).toMatchObject([
      { channelOrderNo: next.channelOrderNo, idempotencyKey: next.idempotencyKey },
    ]);
    expect((await state(purchase.id)).purchase).toMatchObject({
      status: 'FAILED',
      failureCode: '4010',
    });
  });

  it('counts on from the latest attempt', async () => {
    const { unitId } = await failFirst();
    const second = await purchases.retryFailed(unitId, STAFF);
    await provider.scenario('create', 'fail:4010');
    await purchases.submit(second);
    const third = await purchases.retryFailed(unitId, STAFF);
    expect((await state(third)).purchase).toMatchObject({
      attemptNo: 3,
      channelOrderNo: expect.stringMatching(/\d-A3$/),
    });
  });

  it('keeps the attention code while another unit is failed', async () => {
    const sold = await failFirst(2);
    const other = sold.purchases[1]!;
    await provider.scenario('create', 'fail:4010');
    await purchases.submit(other.id);

    await purchases.retryFailed(sold.unitId, STAFF);
    expect((await state(other.id)).order.attentionReason).toBe('PURCHASE_FAILED');
    await purchases.retryFailed(other.unitId, STAFF);
    expect((await state(other.id)).order.attentionReason).toBeNull();
  });

  it('creates one attempt when two staff click at once', async () => {
    const { unitId } = await failFirst();
    const results = await Promise.allSettled([
      purchases.retryFailed(unitId, STAFF),
      purchases.retryFailed(unitId, STAFF),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: refusedWith('UNIT_NOT_FAILED'),
    });
    expect(await db.esimPurchase.count()).toBe(2);
  });

  it('is refused while the outcome is unknown', async () => {
    const { purchase, unitId } = await sell();
    await sendWithUnknownOutcome(purchase.id, true);
    await expect(purchases.retryFailed(unitId, STAFF)).rejects.toEqual(
      refusedWith('UNIT_NOT_FAILED'),
    );
    expect(await db.esimPurchase.count()).toBe(1);
  });

  it('is refused for an unknown unit, one on hold, and one whose latest purchase is not failed', async () => {
    await expect(purchases.retryFailed(UNKNOWN_ID, STAFF)).rejects.toEqual(
      refusedWith('UNIT_NOT_FOUND'),
    );
    const { purchase, unitId } = await failFirst();
    await hold(unitId);
    await expect(purchases.retryFailed(unitId, STAFF)).rejects.toEqual(refusedWith('UNIT_ON_HOLD'));
    await hold(unitId, false);
    await db.esimPurchase.update({ where: { id: purchase.id }, data: { status: 'SURPLUS' } });
    await expect(purchases.retryFailed(unitId, STAFF)).rejects.toEqual(
      refusedWith('PURCHASE_NOT_FAILED'),
    );
    expect(await db.esimPurchase.count()).toBe(1);
  });

  describe('looks the failed attempt up first', () => {
    it('and refuses when the provider has the order', async () => {
      const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
      const { purchase, unitId } = await sell();
      await sendWithUnknownOutcome(purchase.id, true);
      await db.esimPurchase.update({ where: { id: purchase.id }, data: { failureCode: '4010' } });
      later(10 * MINUTE);
      vi.spyOn(client, 'findOrder').mockResolvedValueOnce(null);
      await purchases.submit(purchase.id);

      await expect(purchases.retryFailed(unitId, STAFF)).rejects.toEqual(
        refusedWith('ALREADY_BOUGHT'),
      );
      const after = await state(purchase.id);
      expect(after.purchase).toMatchObject({
        status: 'FAILED',
        providerOrderNo: (await provider.orders())[0]!.orderNo,
      });
      expect(after.unit.status).toBe('FAILED');
      expect(after.order.attentionReason).toBe('PURCHASE_FAILED,LATE_PURCHASE');
      expect(error).toHaveBeenCalledTimes(1);
      expect(await db.esimPurchase.count()).toBe(1);
    });

    it('and refuses for now when the lookup fails', async () => {
      const { unitId } = await failFirst();
      await provider.scenario('orders', 'fail:2000');
      await expect(purchases.retryFailed(unitId, STAFF)).rejects.toEqual(
        refusedWith('TRY_AGAIN_LATER'),
      );
      expect(await db.esimPurchase.count()).toBe(1);
      await purchases.retryFailed(unitId, STAFF);
    });

    it.each(['5044', '4010'])(
      'and goes on when the provider shows the order as failed with %s',
      async (code) => {
        const { purchase, unitId } = await failFirst();
        await provider.scenario('create', `issue_fail:${code}`);
        const { idempotencyKey, channelOrderNo } = purchase;
        const reply = await client.createOrder(
          { productCode: PRODUCT_CODE, channelOrderNo, idempotencyKey },
          performance.now() + MINUTE,
        );
        await vi.waitFor(async () =>
          expect(await client.findOrder(channelOrderNo)).toMatchObject({ profileStatus: 'failed' }),
        );
        // As the webhook will save it.
        const { providerOrderNo } = reply as { providerOrderNo: string };
        await db.esimPurchase.update({
          where: { id: purchase.id },
          data: { failureCode: code, providerOrderNo },
        });
        expect((await state(await purchases.retryFailed(unitId, STAFF))).purchase.attemptNo).toBe(2);
      },
    );

    it.each([
      ['4001', false],
      ['4010', false],
      ['NOT_FOUND', false],
      ['5044', true],
    ])('and, when it is missing there, with an order number and code %s: allowed %s', async (failureCode, allowed) => {
      const { purchase, unitId } = await failFirst();
      await db.esimPurchase.update({
        where: { id: purchase.id },
        data: { failureCode, providerOrderNo: 'PV-1' },
      });
      const retry = purchases.retryFailed(unitId, STAFF);
      if (allowed) await expect(retry).resolves.toEqual(expect.any(String));
      else await expect(retry).rejects.toEqual(refusedWith('ALREADY_BOUGHT'));
    });

    it('and refuses when the order turns up right after the lookup', async () => {
      const { purchase, unitId } = await failFirst();
      vi.spyOn(client, 'findOrder').mockImplementationOnce(async () => {
        await db.esimPurchase.update({
          where: { id: purchase.id },
          data: { providerOrderNo: 'PV-1' },
        });
        return null;
      });
      await expect(purchases.retryFailed(unitId, STAFF)).rejects.toEqual(
        refusedWith('ALREADY_BOUGHT'),
      );
    });

    it('and refuses when another attempt was made and failed meanwhile', async () => {
      const { unitId } = await failFirst();
      vi.spyOn(client, 'findOrder').mockImplementationOnce(async () => {
        const second = await purchases.retryFailed(unitId, STAFF);
        await db.esimPurchase.update({ where: { id: second }, data: { status: 'FAILED' } });
        await db.esimUnit.update({ where: { id: unitId }, data: { status: 'FAILED' } });
        return null;
      });
      await expect(purchases.retryFailed(unitId, STAFF)).rejects.toEqual(
        refusedWith('TRY_AGAIN_LATER'),
      );
      expect(await db.esimPurchase.count()).toBe(2);
    });
  });

  it.each([
    [100, true],
    [101, false],
  ])('makes an order number of %i characters: %s', async (length, allowed) => {
    const { purchase, unitId } = await failFirst();
    const channelOrderNo = `${'x'.repeat(length - '-A10'.length)}-A9`;
    await db.esimPurchase.update({
      where: { id: purchase.id },
      data: { attemptNo: 9, channelOrderNo },
    });
    const retry = purchases.retryFailed(unitId, STAFF);
    if (allowed) await expect(retry).resolves.toEqual(expect.any(String));
    else await expect(retry).rejects.toEqual(refusedWith('ORDER_NUMBER_TOO_LONG'));
  });
});
