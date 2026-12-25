import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { money } from '@esim/domain';
import { Logger } from '@nestjs/common';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalisedRefund } from '../src/channels/channel-adapter.js';
import { ChannelAdapters } from '../src/channels/channels.module.js';
import { Clock } from '../src/clock.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { FinanceHandler } from '../src/finance/finance.handler.js';
import { DeliveryService } from '../src/fulfilment/delivery.service.js';
import { EsimStatusService } from '../src/fulfilment/esim-status.service.js';
import { IssueService } from '../src/fulfilment/issue.service.js';
import { Mailer } from '../src/fulfilment/mailer.js';
import { PurchaseService } from '../src/fulfilment/purchase.service.js';
import type { Channel } from '../src/generated/prisma/client.js';
import { type NormalisedOrder, OrderIntakeService } from '../src/orders/order-intake.service.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { ProviderClient } from '../src/provider/provider.client.js';
import { RefundService } from '../src/refunds/refund.service.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { freeHostPort } from './helpers/host-port.js';
import { startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { signIn, type Staff } from './helpers/staff.js';
import { seedDatabase } from './helpers/seed.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

/** USD 2.88, and MYR 17.28 for the buyer. */
const PRODUCT_CODE = 'A-0047-ES-AU-K7-MQ-D-4D/60D-1GB';
/** Of a card that can't be terminated. */
const OTHER_CARD = 'A-0136-ES-AU-ab2-D-4D/60D-2GB';
const CHANNELS: Channel[] = ['WEBSITE', 'SHOPEE', 'LAZADA'];
const MARKETPLACES = ['SHOPEE', 'LAZADA'] as const;
const PREFIX = { WEBSITE: 'WEB', SHOPEE: 'SHP', LAZADA: 'LZD' };
const PRICE = '17.28';
const BUYER = 'aina@example.com';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const UNKNOWN_ID = '01890000-0000-7000-8000-000000000002';
const catalogue: unknown = JSON.parse(
  readFileSync(new URL('../../../data/provider-products.json', import.meta.url), 'utf8'),
);

let testApp: TestApp;
let baseUrl: string;
let db: PrismaService;
let mocks: TestProviderMock;
let worker: TestWorker;
let admin: Staff;
let operations: Staff;
let finance: Staff;
/** What the clocks show, as a distance from the real time. */
let shift: number;
let logs: ReturnType<typeof vi.spyOn>[];

beforeAll(async () => {
  const port = await freeHostPort();
  baseUrl = `http://127.0.0.1:${port}`;
  const shopeePushUrl = `${baseUrl}/webhooks/shopee`;
  // Before the API, which asks the provider too.
  mocks = await startTestProvider({
    webhookUrl: `${baseUrl}/webhooks/provider`,
    webhookDelayMs: 1,
    shopee: { pushUrl: shopeePushUrl },
    lazada: { pushUrl: `${baseUrl}/webhooks/lazada` },
  });
  testApp = await startTestApp({ SHOPEE_PUSH_URL: shopeePushUrl });
  await testApp.app.listen(port, '127.0.0.1');
  expect((testApp.app.getHttpServer().address() as AddressInfo).port).toBe(port);
  db = testApp.db;
  await seedDatabase(catalogue);
  admin = await signIn(testApp.app, db, 'ADMIN');
  operations = await signIn(testApp.app, db, 'OPERATIONS');
  finance = await signIn(testApp.app, db, 'FINANCE');
  worker = await startTestWorker({ without: [FinanceHandler] });
  worker.handlers.registerHandler('finance.stale', async () => {});
});

afterAll(async () => {
  await worker?.close();
  await mocks?.close();
  await testApp?.close();
});

beforeEach(async () => {
  await mocks.reset();
  await db.$executeRaw`
    TRUNCATE "Order", "OutboxEvent", "InboundEvent", "MarketplaceFetch", "AuditLog",
      "IntegrationToken" CASCADE`;
  shift = 0;
  const now = async () => new Date(Date.now() + shift);
  vi.spyOn(worker.app.get(Clock), 'now').mockImplementation(now);
  vi.spyOn(testApp.app.get(Clock), 'now').mockImplementation(now);
  logs = (['log', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(Logger.prototype, level).mockImplementation(() => {}),
  );
});

afterEach(() => vi.restoreAllMocks());

// ------------------------------------------------------------------ Orders

interface TestOrder {
  id: string;
  channel: Channel;
  externalOrderId: string;
}
const nameOf = (channel: Channel) => channel.toLowerCase() as 'shopee' | 'lazada';
const skuOf = (channel: Channel, product = PRODUCT_CODE) => `${PREFIX[channel]}-${product}`;

/** Webhooks and pushes can come at any time: runs jobs until `check` passes. */
const settle = <T>(check: () => Promise<T>) =>
  vi.waitFor(
    async () => {
      await worker.runAllJobs();
      return check();
    },
    { timeout: 10_000, interval: 20 },
  );
const jobs = () => settle(async () => {});

/** Lets a test decide when something goes on. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open: () => open() };
}

const website = () => {
  const http = request(testApp.app.getHttpServer());
  const key = { 'x-api-key': process.env.WEBSITE_API_KEY! };
  return {
    get: (path: string) => http.get(path).set(key),
    post: (path: string, body: object) => http.post(path).set(key).send(body),
  };
};

interface OrderOptions {
  channel: Channel;
  quantity?: number;
  product?: string;
}
let lastOrder = 0;
/** An order that reached us as on the real channel. */
async function placeOrder({
  channel,
  quantity = 1,
  product = PRODUCT_CODE,
}: OrderOptions): Promise<TestOrder> {
  let externalOrderId = `REFUND${++lastOrder}`;
  if (channel === 'WEBSITE') {
    const reply = await website().post('/v1/orders', {
      orderId: externalOrderId,
      buyerEmail: BUYER,
      paidAt: new Date().toISOString(),
      items: [{ lineId: '1', sku: skuOf(channel, product), quantity, unitPriceMyr: PRICE }],
    });
    expect(reply.status).toBe(201);
  } else {
    externalOrderId = await mocks.marketplace(nameOf(channel), 'create', {
      items: [{ sku: skuOf(channel), quantity, price: PRICE }],
      buyerEmail: BUYER,
    });
  }
  return settle(async () => {
    const { id } = await db.order.findUniqueOrThrow({
      where: { channel_externalOrderId: { channel, externalOrderId } },
    });
    return { id, channel, externalOrderId };
  });
}
async function deliveredOrder(options: OrderOptions) {
  const order = await placeOrder(options);
  await settle(async () =>
    expect(new Set((await unitsOf(order)).map(({ status }) => status))).toEqual(
      new Set(['DELIVERED']),
    ),
  );
  return order;
}

const unitsOf = ({ id }: { id: string }) =>
  db.esimUnit.findMany({
    where: { orderItem: { orderId: id } },
    include: { purchases: true },
    orderBy: [{ orderItem: { externalLineId: 'asc' } }, { unitIndex: 'asc' }],
  });
const statusesOf = async (order: TestOrder) => (await unitsOf(order)).map(({ status }) => status);
const holdsOf = async (order: TestOrder) =>
  (await unitsOf(order)).map(({ deliveryHold }) => deliveryHold);
const orderOf = ({ id }: { id: string }) => db.order.findUniqueOrThrow({ where: { id } });
const codesOf = async (order: { id: string }) =>
  ((await orderOf(order)).attentionReason ?? '').split(',').filter(Boolean).sort();
const refundsOf = ({ id }: { id: string }) =>
  db.refund.findMany({
    where: { orderId: id },
    include: { lines: { orderBy: { id: 'asc' } } },
    orderBy: { id: 'asc' },
  });
const refundOf = async (order: { id: string }) => {
  const refunds = await refundsOf(order);
  expect(refunds).toHaveLength(1);
  return refunds[0]!;
};
/** The only line, with amounts as text. */
const line = async (order: { id: string }) => {
  const { lines } = await refundOf(order);
  const active = lines.filter((each) => each.active);
  expect(active).toHaveLength(1);
  const { buyerRefundMyr, providerCreditUsd, ...rest } = active[0]!;
  return {
    ...rest,
    buyerRefundMyr: buyerRefundMyr?.toFixed(2) ?? null,
    providerCreditUsd: providerCreditUsd?.toFixed(2) ?? null,
  };
};
const audits = async (action?: string) =>
  db.auditLog.findMany({ where: { action }, orderBy: { id: 'asc' } });
const events = async (type: string) =>
  (await db.outboxEvent.findMany({ where: { type } })).map(({ entityId }) => entityId).sort();

/** The buyer's page, by the link that is made from our secret. */
async function page({ id }: { id: string }) {
  const token = createHmac('sha256', process.env.ORDER_PAGE_SECRET!)
    .update(`v1:${id}`)
    .digest('base64url');
  const { status, body } = await request(testApp.app.getHttpServer()).get(`/v1/order-page/${token}`);
  expect(status).toBe(200);
  const { items } = body as { items: { units: { status: string; qrCode: string | null }[] }[] };
  return { units: items.flatMap(({ units }) => units) };
}

// ------------------------------------------------------------------ Refunds

const service = () => testApp.app.get(RefundService);
const intake = () => testApp.app.get(OrderIntakeService);

let lastKey = 0;
const ask = (
  { externalOrderId }: TestOrder,
  unitIds: string[],
  data: Partial<{ requestKey: string; reason: string }> = {},
) =>
  website().post(`/v1/orders/${externalOrderId}/refunds`, {
    requestKey: `KEY-${++lastKey}`,
    reason: 'Trip cancelled',
    ...data,
    unitIds,
  });
/** The website asks for these units, or for all. */
async function requested(order: TestOrder, indexes?: number[]) {
  const units = await unitsOf(order);
  const picked = (indexes ?? units.map((_, index) => index)).map((index) => units[index]!.id);
  const { status, body } = await ask(order, picked);
  expect(status).toBe(200);
  await jobs();
  return { id: body.id as string, unitIds: picked };
}
const act = (path: string, body: object = {}, by = admin) => by.post(`/admin/${path}`, body);
const approve = async (
  refundId: string,
  amount: string | string[] = PRICE,
  { by = admin, ...body }: { by?: Staff; usageUnknown?: boolean } = {},
) => {
  const lines = await db.refundLine.findMany({
    where: { refundId, active: true },
    orderBy: { unit: { unitIndex: 'asc' } },
  });
  return act(
    `refunds/${refundId}/approve`,
    {
      lines: lines.map(({ unitId }, index) => ({
        unitId,
        buyerRefundMyr: typeof amount === 'string' ? amount : amount[index],
      })),
      ...body,
    },
    by,
  );
};
const pay = (refundId: string, paymentReference = 'BANK-1') =>
  act(`refunds/${refundId}/buyer-refunded`, { paymentReference }, finance);
const credit = (lineId: string, amountUsd: string, by = finance) =>
  act(`refund-lines/${lineId}/credit`, { amountUsd }, by);
const detail = async (refundId: string, by = admin) => {
  const { status, body } = await by.get(`/admin/refunds/${refundId}`);
  expect(status).toBe(200);
  return body;
};
const refused = (code: string, status = 409) =>
  expect.objectContaining({
    status,
    body: expect.objectContaining({ code, message: expect.any(String) }),
  });
const ok = (reply: { status: number; body: unknown }) => {
  expect(reply).toMatchObject({ status: 200 });
  return reply.body as { id: string; status: string };
};

/** What the marketplace says about a refund of ours, as its adapter reads it. */
let lastRefund = 0;
const report = async (
  order: TestOrder,
  status: NormalisedRefund['status'],
  data: { id?: string; items?: { index?: number; quantity?: number; amount?: string }[] } = {},
): Promise<NormalisedRefund> => {
  const items = await db.orderItem.findMany({
    where: { orderId: order.id },
    orderBy: { externalLineId: 'asc' },
  });
  return {
    externalRefundId: data.id ?? `R${++lastRefund}`,
    externalOrderId: order.externalOrderId,
    status,
    lines: (data.items ?? [{}]).map(({ index = 0, quantity = 1, amount = PRICE }) => ({
      externalLineId: items[index]!.externalLineId,
      quantity,
      amountMyr: money(amount),
    })),
  };
};
const tell = (order: TestOrder, told: NormalisedRefund, readAt?: Date) =>
  service().applyMarketplace(order.channel, told, readAt);

/** From the buyer's wish to the end, as on each channel. `units`: how many of the first item. */
async function refundOne(
  order: TestOrder,
  { buyer, credit: credited }: { buyer: string; credit: string },
) {
  if (order.channel === 'WEBSITE') {
    const { body } = await website().get(`/v1/orders/${order.externalOrderId}`);
    const unitId = body.items[0].units[0].id as string;
    const { id } = ok(await ask(order, [unitId]));
    await jobs();
    ok(await approve(id, buyer));
    ok(await pay(id));
  } else {
    const push = (body: object) => mocks.marketplace(nameOf(order.channel), 'refund', body);
    const id = await push({ orderId: order.externalOrderId, amount: buyer });
    await settle(() => refundOf(order));
    await push({ id, state: 'refunded' });
    await settle(async () => expect((await refundOf(order)).status).toBe('BUYER_REFUNDED'));
    const refund = await refundOf(order);
    if (refund.lines[0]!.unitId === null) {
      const { unitsToConfirm } = await detail(refund.id, operations);
      const unitIds = unitsToConfirm[0].suggestedUnitIds;
      ok(await act(`refunds/${refund.id}/confirm-units`, { unitIds }, operations));
      await jobs();
    }
  }
  ok(await credit((await line(order)).id, credited));
}

describe.each(CHANNELS)('%s', (channel) => {
  it('refunds an eSIM that was not used yet', async () => {
    const order = await deliveredOrder({ channel });
    await refundOne(order, { buyer: PRICE, credit: '2.88' });
    expect(await line(order)).toMatchObject({
      buyerRefundMyr: '17.28',
      providerCreditUsd: '2.88',
      creditStatus: 'RECORDED',
      usageAtRequest: 'NOT_ACTIVATED',
      usedMb: '0',
      profileState: 'Released',
    });
    expect((await refundOf(order)).status).toBe('CLOSED');
    expect(await orderOf(order)).toMatchObject({ status: 'REFUNDED', attentionReason: null });
    expect(await page(order)).toEqual({ units: [{ status: 'refunded', qrCode: null }] });
  });

  it('refunds an eSIM after a few days of use, with other amounts', async () => {
    const order = await deliveredOrder({ channel });
    const { orderNo } = (await mocks.orders())[0]!;
    await mocks.changeStatus(orderNo, 'activated');
    await settle(async () =>
      expect((await unitsOf(order))[0]!.purchases[0]!.activatedAt).not.toBeNull(),
    );
    await refundOne(order, { buyer: '8.00', credit: '0.50' });
    expect(await line(order)).toMatchObject({
      buyerRefundMyr: '8.00',
      providerCreditUsd: '0.50',
      usageAtRequest: 'USED',
      usedMb: '100',
      profileState: 'Enabled',
    });
    expect((await page(order)).units).toEqual([{ status: 'refunded', qrCode: null }]);
  });

  it('refunding 1 of 3 leaves the other two usable', async () => {
    const order = await deliveredOrder({ channel, quantity: 3 });
    const before = (await page(order)).units.map(({ qrCode }) => qrCode);
    const mails = await mocks.mails();
    await refundOne(order, { buyer: '17.28', credit: '0.00' });
    const { units } = await page(order);
    expect(units.filter((unit) => unit.qrCode)).toHaveLength(2);
    // Lazada names a line, which need not be the first.
    const index = units.findIndex(({ status }) => status === 'refunded');
    expect(units.map(({ status, qrCode }) => [status, qrCode])).toEqual(
      before.map((qrCode, at) => (at === index ? ['refunded', null] : ['ready', qrCode])),
    );
    expect(await line(order)).toMatchObject({
      buyerRefundMyr: '17.28',
      providerCreditUsd: '0.00',
      creditStatus: 'RECORDED',
    });
    expect((await statusesOf(order)).sort()).toEqual(['DELIVERED', 'DELIVERED', 'REFUNDED']);
    expect((await holdsOf(order)).filter((_, at) => at !== index)).toEqual([false, false]);
    expect(await orderOf(order)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
    // No second eSIM, and no second message.
    expect(await mocks.orders()).toHaveLength(3);
    expect(await mocks.mails()).toEqual(mails);
  });

  it('refunds before anything was bought, which buys nothing and needs no credit', async () => {
    const order = await unsentOrder({ channel, quantity: 2 });
    const refundId = await refundUnits(order, [0, 1]);
    expect(await statusesOf(order)).toEqual(['CANCELLED', 'CANCELLED']);
    expect(await refundOf(order)).toMatchObject({
      id: refundId,
      status: 'CLOSED',
      lines: [{ creditStatus: 'NOT_NEEDED' }, { creditStatus: 'NOT_NEEDED' }],
    });
    await jobs();
    expect(await mocks.orders()).toEqual([]);
    const purchases = (await unitsOf(order)).flatMap((unit) => unit.purchases);
    expect(purchases.map(({ status }) => status)).toEqual(['CANCELLED', 'CANCELLED']);
    // Nothing is bought for them later either.
    shift = HOUR;
    await worker.app.get(Sweeper).runOnce();
    await jobs();
    expect(await mocks.orders()).toEqual([]);
  });
});

/** The order as its marketplace would report it again. */
const received = ({ channel, externalOrderId }: TestOrder) =>
  worker.app.get(ChannelAdapters).of(channel as 'SHOPEE' | 'LAZADA').fetchOrder(externalOrderId);

/** Taken in and paid, with its purchases not sent yet. */
async function unsentOrder({
  channel = 'WEBSITE',
  quantity = 1,
  ...data
}: { channel?: Channel; quantity?: number } & Partial<NormalisedOrder> = {}): Promise<
  TestOrder & { received: NormalisedOrder }
> {
  const externalOrderId = `REFUND${++lastOrder}`;
  // Lazada gives every unit a line of its own.
  const lines = channel === 'LAZADA' ? quantity : 1;
  const received: NormalisedOrder = {
    channel,
    externalOrderId,
    paymentState: 'PAID',
    buyerName: null,
    buyerEmail: BUYER,
    orderedAt: new Date(),
    paidAt: new Date(),
    items: Array.from({ length: lines }, (_, index) => ({
      externalLineId: String(index + 1),
      sku: skuOf(channel),
      title: '',
      unitPriceMyr: money(PRICE),
      quantity: quantity / lines,
    })),
    ...data,
  };
  const { orderId } = await intake().upsert(received);
  return { id: orderId, channel, externalOrderId, received };
}
/** The whole way of a refund for these units, up to the money. Returns the refund's id. */
async function refundUnits(order: TestOrder, indexes: number[]): Promise<string> {
  if (order.channel === 'WEBSITE') {
    const { id } = await requested(order, indexes);
    ok(await approve(id));
    ok(await pay(id));
    return id;
  }
  const isLazada = order.channel === 'LAZADA';
  const items = isLazada
    ? indexes.map((index) => ({ index }))
    : [{ quantity: indexes.length, amount: money(PRICE).times(indexes.length).toFixed(2) }];
  const refund = (await tell(order, await report(order, 'REFUNDED', { items })))!;
  const { lines } = await refundOf(order);
  if (lines.some(({ unitId }) => unitId === null)) {
    const units = await unitsOf(order);
    await service().confirmUnits(refund.id, indexes.map((index) => units[index]!.id), operations.user.id);
  }
  return refund.id;
}
/** Sent, and accepted by the provider, but its eSIM hasn't come. */
async function sentOrder(options: { channel?: Channel; quantity?: number } = {}) {
  const order = await unsentOrder(options);
  await mocks.scenario('create', 'no_webhook', 100);
  await jobs();
  expect(new Set(await statusesOf(order))).toEqual(new Set(['PURCHASING']));
  return order;
}
/** Makes a delivered unit one whose purchase was never sent. */
async function unsend({ id, purchases }: Awaited<ReturnType<typeof unitsOf>>[number]) {
  await db.esimUnit.update({ where: { id }, data: { status: 'PENDING', deliveredAt: null } });
  await db.esimPurchase.update({
    where: { id: purchases[0]!.id },
    data: { status: 'CREATED', iccid: null, qrCode: null, providerOrderNo: null },
  });
}
/** The provider's answer to a unit's purchase, as its webhook would bring it. */
async function answer(order: TestOrder, index = 0, code = '0000') {
  const { idempotencyKey } = (await unitsOf(order))[index]!.purchases.at(-1)!;
  const sold = (await mocks.orders()).find((each) => each.idempotencyKey === idempotencyKey)!;
  const { orderNo, iccid, qrCode } = sold;
  return worker.app.get(IssueService).applyResult({
    idempotencyKey,
    code,
    orderNo,
    ...(code === '0000' && { esim: { orderNo, iccid: iccid!, qrCode: qrCode! } }),
  });
}

describe('a refund while the purchase is on its way', () => {
  it.each(CHANNELS)('%s: stores the eSIM, never delivers it, and waits for the credit', async (channel) => {
    const order = await sentOrder({ channel });
    await refundUnits(order, [0]);
    expect(await statusesOf(order)).toEqual(['REFUNDED']);
    expect(await line(order)).toMatchObject({ creditStatus: 'PENDING', providerCreditUsd: null });
    const { id: lineId } = await line(order);
    expect(await credit(lineId, '1.00')).toEqual(refused('PURCHASE_NOT_SETTLED'));

    expect(await answer(order)).toBe('ISSUED');
    await jobs();
    expect(await unitsOf(order)).toMatchObject([
      { status: 'REFUNDED', purchases: [{ status: 'SUCCEEDED', qrCode: expect.stringMatching(/^LPA/) }] },
    ]);
    expect(await mocks.mails()).toEqual([]);
    expect(await db.deliveryAttempt.count()).toBe(0);
    // Its refund takes care of it, so nothing else has to be shown.
    expect(await codesOf(order)).toEqual([]);
    expect((await refundOf(order)).status).toBe('BUYER_REFUNDED');
    ok(await credit(lineId, '1.00'));
    expect((await refundOf(order)).status).toBe('CLOSED');
  });

  it.each(CHANNELS)('%s: needs no credit once the purchase fails', async (channel) => {
    const order = await sentOrder({ channel });
    await refundUnits(order, [0]);
    await answer(order, 0, '5044');
    expect(await line(order)).toMatchObject({ creditStatus: 'NOT_NEEDED' });
    expect((await refundOf(order)).status).toBe('CLOSED');
    expect(await orderOf(order)).toMatchObject({
      status: 'REFUNDED',
      attentionReason: null,
    });
    expect(await credit((await line(order)).id, '0')).toEqual(refused('CREDIT_NOT_NEEDED'));

    // The provider sold it after all: now it is a spare eSIM.
    await answer(order);
    expect(await codesOf(order)).toEqual(['BOUGHT_FOR_ENDED_UNIT']);
    expect((await refundOf(order)).status).toBe('CLOSED');
    const purchase = (await unitsOf(order))[0]!.purchases[0]!;
    ok(await act(`purchases/${purchase.id}/credit`, { amountUsd: '2.88' }, finance));
    expect(await codesOf(order)).toEqual([]);
    // Another word about the same sale doesn't bring it back.
    await answer(order);
    expect(await codesOf(order)).toEqual([]);
  });

  it('is never sent again after an unknown outcome', async () => {
    const order = await unsentOrder({ channel: 'SHOPEE' });
    const purchaseId = (await unitsOf(order))[0]!.purchases[0]!.id;
    const submit = () => worker.app.get(PurchaseService).submit(purchaseId);
    await mocks.scenario('create', 'rate_limited');
    await expect(submit()).rejects.toThrow('0429');
    await tell(order, await report(order, 'REFUNDED'));
    expect(await line(order)).toMatchObject({ creditStatus: 'PENDING' });
    shift = MINUTE;
    await expect(submit()).rejects.toThrow('no such order');
    shift = 11 * MINUTE;
    await submit();
    expect(await unitsOf(order)).toMatchObject([
      { status: 'REFUNDED', purchases: [{ status: 'FAILED', sendCount: 1 }] },
    ]);
    expect((await refundOf(order)).status).toBe('CLOSED');
  });

  it('and the send running together never both win', async () => {
    const outcomes = await runInTurn(12, async (round) => {
      const order = await unsentOrder({ channel: 'SHOPEE' });
      const purchaseId = (await unitsOf(order))[0]!.purchases[0]!.id;
      const told = await report(order, 'REFUNDED');
      const submit = () => worker.app.get(PurchaseService).submit(purchaseId);
      const refund = () => tell(order, told);
      await Promise.all(round % 2 ? [submit(), refund()] : [refund(), submit()]);
      const [unit] = await unitsOf(order);
      const { creditStatus } = await line(order);
      return [unit!.status, unit!.purchases[0]!.status, unit!.purchases[0]!.sendCount, creditStatus];
    });
    for (const outcome of outcomes) {
      expect([
        ['CANCELLED', 'CANCELLED', 0, 'NOT_NEEDED'],
        ['REFUNDED', 'SUBMITTED', 1, 'PENDING'],
      ]).toContainEqual(outcome);
    }
    const sent = outcomes.filter(([status]) => status === 'REFUNDED').length;
    expect(await mocks.orders()).toHaveLength(sent);
  });

  it('and the eSIM arriving together never deliver it', async () => {
    const outcomes = await runInTurn(8, async () => {
      const order = await sentOrder({ channel: 'SHOPEE' });
      const told = await report(order, 'REFUNDED');
      await Promise.all([answer(order), tell(order, told)]);
      await jobs();
      return [await statusesOf(order), (await line(order)).creditStatus, await codesOf(order)];
    });
    expect(outcomes).toEqual(Array(8).fill([['REFUNDED'], 'PENDING', []]));
    expect(await db.deliveryAttempt.count({ where: { status: 'SENT' } })).toBe(0);
  });
});

/** One after another, as each round needs the database for itself. */
const runInTurn = async <T>(rounds: number, work: (round: number) => Promise<T>): Promise<T[]> =>
  rounds === 0 ? [] : [...(await runInTurn(rounds - 1, work)), await work(rounds)];

describe('a refund while the link is being sent', () => {
  /** Runs `meanwhile` while the message is on its way. */
  const duringSend = (meanwhile: () => Promise<unknown>) => {
    const mailer = worker.app.get(Mailer);
    const send = mailer.send.bind(mailer);
    return vi.spyOn(mailer, 'send').mockImplementationOnce(async (mail) => {
      await meanwhile();
      return send(mail);
    });
  };
  const readyOrder = async (options: { channel?: Channel; quantity?: number } = {}) => {
    const order = await sentOrder(options);
    const units = await unitsOf(order);
    await Promise.all(units.map((_, index) => answer(order, index)));
    return { order, unitIds: units.map(({ id }) => id) };
  };

  it('does not mark the unit delivered, and shows no QR code', async () => {
    const { order, unitIds } = await readyOrder({ channel: 'SHOPEE' });
    const told = await report(order, 'REFUNDED');
    duringSend(() => tell(order, told));
    await worker.app.get(DeliveryService).deliver(unitIds[0]!);
    await jobs();
    expect(await statusesOf(order)).toEqual(['REFUNDED']);
    expect((await page(order)).units).toEqual([{ status: 'refunded', qrCode: null }]);
    expect(await mocks.mails()).toHaveLength(1);
  });

  it('delivers the other units, and this one after a rejection', async () => {
    const { order, unitIds } = await readyOrder({ quantity: 2 });
    let refundId = '';
    duringSend(async () => ({ id: refundId } = ok(await ask(order, [unitIds[0]!]))));
    await worker.app.get(DeliveryService).deliver(unitIds[0]!);
    expect(await statusesOf(order)).toEqual(['ISSUED', 'DELIVERED']);
    expect((await page(order)).units).toMatchObject([
      { status: 'on_hold', qrCode: null },
      { status: 'ready', qrCode: expect.any(String) },
    ]);
    ok(await act(`refunds/${refundId}/reject`, { reason: 'Used already' }));
    await jobs();
    expect(await statusesOf(order)).toEqual(['DELIVERED', 'DELIVERED']);
  });
});

describe('a request', () => {
  it('holds its units at once, and a rejection lets them go on', async () => {
    const order = await unsentOrder({ quantity: 2 });
    const { id } = await requested(order, [0]);
    expect(await holdsOf(order)).toEqual([true, false]);
    await settle(async () => expect(await statusesOf(order)).toEqual(['PENDING', 'DELIVERED']));
    expect(await line(order)).toMatchObject({ heldUnitIds: [(await unitsOf(order))[0]!.id] });

    ok(await act(`refunds/${id}/reject`, { reason: 'Not within our terms' }));
    expect(await refundOf(order)).toMatchObject({
      status: 'REJECTED',
      rejectionReason: 'Not within our terms',
      decidedById: admin.user.id,
      lines: [{ active: false, heldUnitIds: [], creditStatus: 'NOT_NEEDED' }],
    });
    await settle(async () => expect(await statusesOf(order)).toEqual(['DELIVERED', 'DELIVERED']));
    expect(await orderOf(order)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
    // The unit is free for another request.
    expect((await ask(order, [(await unitsOf(order))[0]!.id])).status).toBe(200);
  });

  it('hides a delivered eSIM until it is rejected', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE', quantity: 2 });
    const [shown] = (await page(order)).units;
    const { id } = await requested(order, [0]);
    expect((await page(order)).units[0]).toEqual({ status: 'on_hold', qrCode: null });
    const mails = await mocks.mails();
    ok(await act(`refunds/${id}/reject`, { reason: 'No' }));
    await jobs();
    expect((await page(order)).units[0]).toEqual(shown);
    expect(await mocks.mails()).toEqual(mails);
  });

  it.each([
    ['a lookup of an order that was accepted', 'purchase.check', true],
    ['another try of one that has no answer', 'purchase.requested', false],
  ])('queues %s when it is released', async (_, type, isAccepted) => {
    const order = await sentOrder();
    if (!isAccepted) await db.esimPurchase.updateMany({ data: { providerOrderNo: null } });
    const { id } = await requested(order);
    await db.outboxEvent.deleteMany();
    ok(await act(`refunds/${id}/reject`, { reason: 'No' }));
    const { id: purchaseId } = (await unitsOf(order))[0]!.purchases[0]!;
    expect(await events(type)).toEqual([purchaseId]);
  });

  it('gives a delivery that had failed another 24 hours', async () => {
    const order = await sentOrder();
    await answer(order);
    const [unit] = await unitsOf(order);
    const at = new Date(Date.now() - 30 * HOUR);
    await db.deliveryAttempt.create({
      data: { unitId: unit!.id, medium: 'EMAIL', status: 'FAILED', error: 'MAIL_HTTP_500', createdAt: at },
    });
    const { id } = await requested(order);
    ok(await act(`refunds/${id}/reject`, { reason: 'No' }));
    await mocks.scenario('mail', 'fail');
    await expect(worker.app.get(DeliveryService).deliver(unit!.id)).rejects.toThrow('MAIL_');
    expect(await codesOf(order)).toEqual([]);
    await jobs();
    expect(await statusesOf(order)).toEqual(['DELIVERED']);
  });

  it('is the same refund for the same key, and a conflict for other content', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE', quantity: 2 });
    const [first, second] = (await unitsOf(order)).map(({ id }) => id);
    const requestKey = 'ONE';
    const replies = await Promise.all(
      Array.from({ length: 10 }, () => ask(order, [first!, second!], { requestKey })),
    );
    expect(new Set(replies.map((reply) => ok(reply).id)).size).toBe(1);
    expect((await refundOf(order)).lines).toHaveLength(2);
    expect(await audits('refund.requested')).toHaveLength(1);
    // In any order, and also once it is decided.
    ok(await ask(order, [second!, first!], { requestKey }));
    await jobs();
    ok(await approve((await refundOf(order)).id));
    expect(ok(await ask(order, [first!, second!], { requestKey })).status).toBe('APPROVED');

    const other = await deliveredOrder({ channel: 'WEBSITE' });
    const used = refused('REQUEST_KEY_USED');
    expect(await ask(order, [first!], { requestKey })).toEqual(used);
    expect(await ask(order, [first!, second!], { requestKey, reason: 'Other' })).toEqual(used);
    expect(await ask(other, [(await unitsOf(other))[0]!.id], { requestKey })).toEqual(used);
  });

  it('with one key for two orders at once is taken once', async () => {
    const orders = [await unsentOrder(), await unsentOrder()];
    const units = (await Promise.all(orders.map(unitsOf))).map((all) => all[0]!.id);
    const replies = await Promise.all(
      orders.map((order, index) => ask(order, [units[index]!], { requestKey: 'SHARED' })),
    );
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await db.refund.count()).toBe(1);
  });

  it('for a unit that is refunded, or in an open refund, is refused', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE', quantity: 3 });
    const ids = (await unitsOf(order)).map(({ id }) => id);
    const { id } = await requested(order, [0]);
    const taken = refused('UNIT_ALREADY_REFUNDED');
    expect(await ask(order, [ids[1]!, ids[0]!])).toEqual(taken);
    expect(await holdsOf(order)).toEqual([true, false, false]);
    ok(await approve(id));
    expect(await ask(order, [ids[0]!])).toEqual(taken);
    const twice = await Promise.all([ask(order, [ids[1]!]), ask(order, [ids[1]!])]);
    expect(twice.map(({ status }) => status).sort()).toEqual([200, 409]);
  });

  it('is refused for an unpaid or unknown order, an unknown unit, and input that is not valid', async () => {
    const order = await unsentOrder({ paymentState: 'UNPAID', paidAt: null });
    const [unit] = await unitsOf(order);
    expect(await ask(order, [unit!.id])).toEqual(refused('ORDER_NOT_PAID'));
    const other = await unsentOrder();
    expect(await ask(other, [unit!.id])).toEqual(refused('UNIT_NOT_FOUND', 404));
    expect(await ask({ ...order, externalOrderId: 'NONE' }, [unit!.id])).toEqual(
      refused('ORDER_NOT_FOUND', 404),
    );
    const shopee = await unsentOrder({ channel: 'SHOPEE' });
    expect(await ask(shopee, [unit!.id])).toEqual(refused('ORDER_NOT_FOUND', 404));
    const bad = await Promise.all([
      ask(other, []),
      ask(other, [unit!.id, unit!.id]),
      ask(other, [unit!.id], { reason: ' ' }),
      ask(other, [unit!.id], { requestKey: '' }),
    ]);
    expect(bad.map(({ status }) => status)).toEqual([400, 400, 400, 400]);
    const noKey = await fetch(`${baseUrl}/v1/orders/${order.externalOrderId}/refunds`, { method: 'POST' });
    expect(noKey.status).toBe(401);
    expect(await db.refund.count()).toBe(0);
  });

  it('keeps a hold that has another cause', async () => {
    const order = await unsentOrder({ isLate: true, channel: 'SHOPEE' });
    expect(await holdsOf(order)).toEqual([true]);
    const told = await report(order, 'REQUESTED');
    await tell(order, told);
    expect(await line(order)).toMatchObject({ heldUnitIds: [] });
    await tell(order, { ...told, status: 'WITHDRAWN' });
    expect(await holdsOf(order)).toEqual([true]);
    expect(await codesOf(order)).toEqual(['FIRST_SEEN_LATE']);
    // A refund that was withdrawn doesn't keep staff from buying.
    ok(await act(`orders/${order.id}/buy-held-units`, {}, operations));
  });

  it('leaves a hold to the payment that needs it too', async () => {
    const unpaid = await unsentOrder({ channel: 'SHOPEE', paymentState: 'UNPAID', paidAt: null });
    const told = await report(unpaid, 'REQUESTED');
    await tell(unpaid, told);
    await intake().upsert({
      ...unpaid.received,
      paymentState: 'PAID',
      paidAt: new Date(),
      isLate: true,
    });
    await tell(unpaid, { ...told, status: 'REJECTED' });
    expect(await holdsOf(unpaid)).toEqual([true]);
    expect(await codesOf(unpaid)).toEqual(['FIRST_SEEN_LATE']);
  });

  it('blocks another purchase of its unit, also once it is completed', async () => {
    const order = await unsentOrder({ channel: 'SHOPEE' });
    await mocks.scenario('create', 'fail:4010');
    await jobs();
    expect(await codesOf(order)).toEqual(['PURCHASE_FAILED']);
    const told = await report(order, 'REQUESTED');
    await tell(order, told);
    const retry = async () => act(`units/${(await unitsOf(order))[0]!.id}/retry-purchase`);
    expect(await retry()).toEqual(refused('UNIT_HAS_REFUND'));
    await tell(order, { ...told, status: 'REFUNDED' });
    expect(await retry()).toEqual(refused('UNIT_HAS_REFUND'));
    // Nothing was bought, so nothing is left to do.
    expect(await statusesOf(order)).toEqual(['CANCELLED']);
    expect(await refundOf(order)).toMatchObject({ status: 'CLOSED', lines: [{ creditStatus: 'NOT_NEEDED' }] });
    expect(await orderOf(order)).toMatchObject({ status: 'CANCELLED', attentionReason: null });
  });
});

describe('the check of the use', () => {
  it('is made by a job, and again by staff', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE' });
    const { id } = await requested(order);
    expect(await line(order)).toMatchObject({
      usageAtRequest: 'NOT_ACTIVATED',
      usageCheckedAt: expect.any(Date),
      usageDueAt: null,
    });
    const { orderNo } = (await mocks.orders())[0]!;
    await mocks.changeStatus(orderNo, 'activated');
    const reply = await act(`refunds/${id}/check-usage`, {}, operations);
    expect(reply.body.lines[0]).toMatchObject({
      usage: { isIssued: true, atRequest: 'USED', profileState: 'Enabled', usedMb: '100' },
      suggestedRefundMyr: null,
    });
    expect(await audits('refund.check_usage')).toMatchObject([
      { actorId: null },
      { actorId: operations.user.id },
    ]);
  });

  it('is needed from the last 15 minutes to approve', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE' });
    const { id } = await requested(order);
    shift = 16 * MINUTE;
    expect(await approve(id)).toEqual(refused('USAGE_CHECK_NEEDED'));
    // Saying that no one knows doesn't replace asking.
    expect(await approve(id, PRICE, { usageUnknown: true })).toEqual(refused('USAGE_CHECK_NEEDED'));
    ok(await act(`refunds/${id}/check-usage`));
    ok(await approve(id));
  });

  it('is needed again once the provider reports that the eSIM is in use', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE' });
    const { id } = await requested(order);
    await db.esimPurchase.updateMany({ data: { activatedAt: new Date() } });
    expect(await approve(id)).toEqual(refused('USAGE_CHECK_NEEDED'));
  });

  it('can be left out only if the provider gives no answer, and staff say so', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE' });
    await mocks.scenario('orders', 'fail:2000', 1);
    const [unit] = await unitsOf(order);
    const { id } = ok(await ask(order, [unit!.id]));
    const [due] = await db.outboxEvent.findMany({ where: { type: 'refund.changed' } });
    const job = () => worker.handlers.handle('refund.changed', id, due!.id);
    await expect(job()).rejects.toMatchObject({ delayMs: expect.any(Number) });
    expect(await line(order)).toMatchObject({ usageAtRequest: 'UNKNOWN', usageDueAt: expect.any(Date) });
    expect(await approve(id)).toEqual(refused('USAGE_UNKNOWN'));
    ok(await approve(id, PRICE, { usageUnknown: true }));
    expect(await audits('refund.approve')).toMatchObject([{ after: { usageUnknown: true } }]);
    // What it was decided on stays.
    await job();
    expect(await line(order)).toMatchObject({ usageAtRequest: 'UNKNOWN', usageDueAt: null });
  });

  it('is brought back by the sweep, and given up after 24 hours', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE' });
    const [unit] = await unitsOf(order);
    const { id } = ok(await ask(order, [unit!.id]));
    await db.outboxEvent.deleteMany();
    const sweep = async () => (await worker.app.get(Sweeper).runOnce()).refunds;
    expect(await sweep()).toBe(1);
    await db.outboxEvent.updateMany({ data: { publishedAt: new Date() } });
    expect(await sweep()).toBe(0);
    shift = 25 * HOUR;
    await mocks.scenario('orders', 'fail:2000');
    await expect(worker.handlers.handle('refund.changed', id, UNKNOWN_ID)).rejects.toThrow('given up');
    expect(await line(order)).toMatchObject({ usageAtRequest: 'UNKNOWN', usageDueAt: null });
    expect(await sweep()).toBe(0);
  });

  it('is given up per eSIM, 24 hours after each was due', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE', quantity: 2 });
    const units = await unitsOf(order);
    const { id } = ok(await ask(order, units.map((unit) => unit.id)));
    const [first, second] = (await refundOf(order)).lines;
    const dueAt = new Date(second!.usageDueAt!.getTime() + 2 * HOUR);
    await db.refundLine.update({ where: { id: second!.id }, data: { usageDueAt: dueAt } });
    shift = 25 * HOUR;
    await db.outboxEvent.deleteMany();
    await mocks.scenario('orders', 'fail:2000', 100);
    const job = () => worker.handlers.handle('refund.changed', id, UNKNOWN_ID);
    await expect(job()).rejects.toMatchObject({ delayMs: expect.any(Number) });
    const due = async () => (await refundOf(order)).lines.map(({ usageDueAt }) => usageDueAt);
    expect(await due()).toEqual([null, dueAt]);
    expect(await audits('refund.give_up')).toMatchObject([
      { actorId: null, entityId: order.id, after: { refundId: id, question: 'usage', lineIds: [first!.id] } },
    ]);
    shift = 27 * HOUR;
    await expect(job()).rejects.toThrow('given up');
    expect(await due()).toEqual([null, null]);
    expect(await audits('refund.give_up')).toHaveLength(2);
  });

  it('keeps the answer of the newest one, whichever is saved last', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE' });
    const { id } = await requested(order);
    const provider = testApp.app.get(ProviderClient);
    const getUsage = provider.getUsage.bind(provider);
    const [begun, goOn] = [gate(), gate()];
    vi.spyOn(provider, 'getUsage').mockImplementationOnce(async (orderNo) => {
      begun.open();
      await goOn.opened;
      return getUsage(orderNo);
    });
    const old = act(`refunds/${id}/check-usage`);
    const older = old.then((reply) => reply);
    await begun.opened;
    await mocks.changeStatus((await mocks.orders())[0]!.orderNo, 'activated');
    shift = MINUTE;
    ok(await act(`refunds/${id}/check-usage`, {}, operations));
    const newest = await line(order);
    expect(newest).toMatchObject({ usageAtRequest: 'USED' });
    const before = await audits('refund.check_usage');
    goOn.open();
    ok(await older);
    expect(await line(order)).toEqual(newest);
    expect(await audits('refund.check_usage')).toEqual(before);
  });

  it('is not needed for an eSIM that was never issued', async () => {
    const order = await unsentOrder();
    const { id } = await requested(order);
    expect(await act(`refunds/${id}/check-usage`)).toEqual(refused('NOTHING_TO_CHECK'));
    ok(await approve(id));
  });

  it('asks nothing while a transaction is open, and saves many at once', async () => {
    const [one, many] = [
      await deliveredOrder({ channel: 'WEBSITE' }),
      await deliveredOrder({ channel: 'WEBSITE', quantity: 12 }),
    ];
    const check = async (order: TestOrder) => {
      const { id } = await requested(order);
      // The first one may need a token.
      ok(await act(`refunds/${id}/check-usage`));
      return (await countQueries(() => act(`refunds/${id}/check-usage`))).count;
    };
    expect(await check(many)).toBe(await check(one));
  });
});

describe('approving', () => {
  const open = async (quantity = 1) => {
    const order = await deliveredOrder({ channel: 'WEBSITE', quantity });
    return { order, ...(await requested(order)) };
  };

  it('refuses more than the buyer paid for the unit', async () => {
    const { id } = await open();
    expect((await approve(id, '17.29')).body.code).toBe('REFUND_EXCEEDS_PAID');
    ok(await approve(id, '17.28'));
  });

  it('takes an amount per unit, and 0 as well', async () => {
    const { order, id } = await open(3);
    ok(await approve(id, ['0', '17.28', '5.5']));
    const lines = (await refundOf(order)).lines;
    expect(lines.map(({ buyerRefundMyr }) => buyerRefundMyr!.toFixed(2)).sort()).toEqual([
      '0.00',
      '17.28',
      '5.50',
    ]);
    expect((await detail(id)).buyerRefundMyr).toBe('22.78');
  });

  it('needs each unit of the refund once, and amounts that can be read', async () => {
    const { id, unitIds } = await open(2);
    const send = (lines: object[]) => act(`refunds/${id}/approve`, { lines });
    const [first, second] = unitIds.map((unitId) => ({ unitId, buyerRefundMyr: '1.00' }));
    expect(await send([first!])).toEqual(refused('LINES_DO_NOT_FIT'));
    expect(await send([first!, { ...second, unitId: UNKNOWN_ID }])).toEqual(refused('LINES_DO_NOT_FIT'));
    expect((await send([first!, first!])).status).toBe(400);
    const amounts = ['-1', '1.234', '1e2', '', 'abc', 1, null];
    const replies = await Promise.all(
      amounts.map((buyerRefundMyr) => send([first!, { ...second, buyerRefundMyr }])),
    );
    expect(replies.map(({ status }) => status)).toEqual(amounts.map(() => 400));
  });

  it('works once, and the buyer is refunded once', async () => {
    const { order, id } = await open();
    const approvals = await Promise.all([approve(id), approve(id), approve(id)]);
    expect(approvals.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
    expect(await act(`refunds/${id}/reject`, { reason: 'No' })).toEqual(refused('REFUND_NOT_REQUESTED'));
    expect(await refundOf(order)).toMatchObject({
      status: 'APPROVED',
      decidedById: admin.user.id,
      buyerRefundedAt: null,
    });
    const payments = await Promise.all([pay(id), pay(id)]);
    expect(payments.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await refundOf(order)).toMatchObject({
      status: 'BUYER_REFUNDED',
      paymentReference: 'BANK-1',
      buyerRefundedById: finance.user.id,
      buyerRefundedAt: expect.any(Date),
    });
    expect(await audits('refund.approve')).toHaveLength(1);
    expect(await audits('refund.buyer_refunded')).toHaveLength(1);
  });

  it('and rejecting at once leaves one of them', async () => {
    const { order, id } = await open();
    const replies = await Promise.all([approve(id), act(`refunds/${id}/reject`, { reason: 'No' })]);
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
    const [status] = await statusesOf(order);
    expect((await refundOf(order)).status).toBe(status === 'REFUNDED' ? 'APPROVED' : 'REJECTED');
  });

  it('needs a payment reference, and comes before the payment', async () => {
    const { id } = await open();
    expect(await pay(id)).toEqual(refused('REFUND_NOT_APPROVED'));
    ok(await approve(id));
    expect((await pay(id, ' ')).status).toBe(400);
    expect((await pay(id, 'x'.repeat(101))).status).toBe(400);
    ok(await pay(id, 'x'.repeat(100)));
  });

  it('tells the marketplace nothing, but completes an order whose other units are delivered', async () => {
    const order = await unsentOrder({ quantity: 2 });
    const { id } = await requested(order, [0]);
    await settle(async () => expect(await statusesOf(order)).toEqual(['PENDING', 'DELIVERED']));
    expect(await events('order.fulfilled')).toEqual([]);
    ok(await approve(id));
    expect(await events('order.fulfilled')).toEqual([order.id]);
    expect(await orderOf(order)).toMatchObject({ status: 'DELIVERED' });
  });
});

describe('a refund by the marketplace', () => {
  it.each(MARKETPLACES)('%s: the same callback 10 times makes one refund', async (channel) => {
    const order = await deliveredOrder({ channel });
    await Promise.all([1, 2, 3].map(() => mocks.scenario(`${nameOf(channel)}.push`, 'duplicate_webhook')));
    const id = await mocks.marketplace(nameOf(channel), 'refund', { orderId: order.externalOrderId });
    await settle(() => refundOf(order));
    const told = await report(order, 'REFUNDED', { id });
    await db.outboxEvent.deleteMany();
    await Promise.all(Array.from({ length: 10 }, () => tell(order, told)));
    expect(await refundOf(order)).toMatchObject({ status: 'BUYER_REFUNDED', externalRefundId: id });
    expect(await line(order)).toMatchObject({ buyerRefundMyr: PRICE, creditStatus: 'PENDING' });
    expect(await audits('refund.requested')).toHaveLength(1);
    expect(await audits('refund.buyer_refunded')).toHaveLength(1);
    expect(await events('finance.stale')).toEqual([order.id]);
  });

  it.each(MARKETPLACES)('%s: the same callback 10 times at once makes one refund at the first', async (channel) => {
    const order = await deliveredOrder({ channel });
    const told = await report(order, 'REQUESTED');
    await Promise.all(Array.from({ length: 10 }, () => tell(order, told)));
    expect((await refundOf(order)).lines).toHaveLength(1);
  });

  it.each(MARKETPLACES)('%s: is taken in with its order when that is unknown', async (channel) => {
    const name = nameOf(channel);
    // Both pushes of the order are lost.
    await mocks.scenario(`${name}.push`, 'no_webhook');
    const orderId = await mocks.marketplace(name, 'create', {
      items: [{ sku: skuOf(channel), price: PRICE }],
      buyerEmail: BUYER,
    });
    await mocks.marketplace(name, 'refund', { orderId, state: 'refunded' });
    await settle(async () => expect(await db.refund.count()).toBe(1));
    const order = await db.order.findFirstOrThrow();
    expect(order).toMatchObject({ channel, externalOrderId: orderId });
    expect(await line(order)).toMatchObject({ buyerRefundMyr: PRICE });
    expect(await db.marketplaceFetch.findMany()).toMatchObject([{ kind: 'REFUND', status: 'DONE' }]);
  });

  it.each(MARKETPLACES)('%s: is left out if its order is from before go-live', async (channel) => {
    const name = nameOf(channel);
    const adapter = worker.app.get(ChannelAdapters).of(channel);
    const fetchOrder = adapter.fetchOrder.bind(adapter);
    vi.spyOn(adapter, 'fetchOrder').mockImplementation(async (id) => ({
      ...(await fetchOrder(id)),
      orderedAt: new Date('2019-01-01T00:00:00Z'),
    }));
    await mocks.scenario(`${name}.push`, 'no_webhook');
    const orderId = await mocks.marketplace(name, 'create', { items: [{ sku: skuOf(channel) }] });
    await mocks.marketplace(name, 'refund', { orderId });
    await settle(async () =>
      expect(await db.marketplaceFetch.findMany()).toMatchObject([{ kind: 'REFUND', status: 'DONE' }]),
    );
    expect([await db.order.count(), await db.refund.count()]).toEqual([0, 0]);
  });

  it('that is off releases its units', async () => {
    const order = await unsentOrder({ channel: 'SHOPEE' });
    const told = await report(order, 'REQUESTED');
    await tell(order, told);
    await jobs();
    expect(await statusesOf(order)).toEqual(['PENDING']);
    await tell(order, { ...told, status: 'WITHDRAWN' });
    expect(await refundOf(order)).toMatchObject({ status: 'WITHDRAWN', lines: [{ active: false }] });
    await settle(async () => expect(await statusesOf(order)).toEqual(['DELIVERED']));
  });

  it('is not decided by staff', async () => {
    const order = await deliveredOrder({ channel: 'LAZADA' });
    await tell(order, await report(order, 'REQUESTED'));
    await jobs();
    const { id } = await refundOf(order);
    expect(await approve(id)).toEqual(refused('PLATFORM_DECIDES'));
    expect(await act(`refunds/${id}/reject`, { reason: 'No' })).toEqual(refused('PLATFORM_DECIDES'));
    expect(await pay(id)).toEqual(refused('REFUND_NOT_APPROVED'));
  });

  it('keeps an amount above the price, and splits one over its units', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE', quantity: 3 });
    await tell(order, await report(order, 'REFUNDED', { items: [{ quantity: 3, amount: '100.00' }] }));
    const { lines } = await refundOf(order);
    const byUnit = (await unitsOf(order)).map(({ id }) => lines.find(({ unitId }) => unitId === id)!);
    expect(byUnit.map(({ buyerRefundMyr }) => buyerRefundMyr!.toFixed(2))).toEqual(['33.33', '33.33', '33.34']);
    expect(await statusesOf(order)).toEqual(['REFUNDED', 'REFUNDED', 'REFUNDED']);
  });

  it('never goes back, and flags what contradicts it', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE' });
    const told = await report(order, 'REFUNDED');
    await tell(order, told);
    const before = await refundOf(order);
    for (const status of ['REQUESTED', 'REJECTED', 'WITHDRAWN'] as const) {
      // eslint-disable-next-line no-await-in-loop
      await tell(order, { ...told, status });
    }
    const after = await refundOf(order);
    expect(after).toEqual({ ...before, reportedAt: expect.any(Date) });
    expect(await statusesOf(order)).toEqual(['REFUNDED']);
    expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
    const { body } = await admin.get(`/admin/orders/${order.id}`);
    expect(body.attention).toMatchObject([
      { code: 'REFUND_CONFLICT', facts: [{}, {}, {}], actions: ['acknowledge'] },
    ]);
    const factIds = body.attention[0].facts.map(({ id }: { id: string }) => id);
    ok(await act(`orders/${order.id}/acknowledge`, { codes: [{ code: 'REFUND_CONFLICT', factIds }] }));
    await tell(order, { ...told, status: 'REJECTED' });
    expect(await codesOf(order)).toEqual([]);
  });

  describe('that was off and is paid after all', () => {
    const OFF = ['REJECTED', 'WITHDRAWN'] as const;
    /** Which of them count, with the state of their unit. */
    const activeLines = async (order: TestOrder) => {
      const lines = (await refundsOf(order)).flatMap((refund) => refund.lines);
      return lines.filter((each) => each.active);
    };

    it.each(OFF.flatMap((status) => [true, false].map((isKnown) => [status, isKnown] as const)))(
      'takes its effect after %s, and is flagged (reported before that: %s)',
      async (status, isKnown) => {
        const order = await deliveredOrder({ channel: 'SHOPEE' });
        const told = await report(order, 'REQUESTED');
        if (isKnown) await tell(order, told);
        await jobs();
        await tell(order, { ...told, status });
        expect(await holdsOf(order)).toEqual([false]);
        shift = HOUR;
        const { externalRefundId: id } = told;
        await tell(order, await report(order, 'REFUNDED', { id, items: [{ amount: '12.00' }] }));

        const refund = await refundOf(order);
        expect(refund).toMatchObject({ status: 'BUYER_REFUNDED', decidedById: null });
        for (const time of [refund.decidedAt!, refund.buyerRefundedAt!]) {
          expect(time.getTime()).toBeGreaterThan(Date.now() + HOUR - MINUTE);
        }
        expect(refund.lines).toHaveLength(isKnown ? 2 : 1);
        // A new line, for which everything starts afresh.
        expect(await line(order)).toMatchObject({
          unitId: (await unitsOf(order))[0]!.id,
          buyerRefundMyr: '12.00',
          creditStatus: 'PENDING',
          usageAtRequest: 'UNKNOWN',
          usageDueAt: expect.any(Date),
          terminationDueAt: expect.any(Date),
        });
        expect(await statusesOf(order)).toEqual(['REFUNDED']);
        expect((await page(order)).units).toEqual([{ status: 'refunded', qrCode: null }]);
        expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
        expect(await audits('refund.buyer_refunded')).toHaveLength(1);
        const { items } = (await admin.get('/admin/refunds')).body;
        expect(items).toMatchObject([{ units: 1, buyerRefundMyr: '12.00' }]);

        await jobs();
        expect(await line(order)).toMatchObject({
          usageAtRequest: 'NOT_ACTIVATED',
          usageDueAt: null,
          terminationResult: 'NOT_USED',
        });
        ok(await credit((await line(order)).id, '2.88'));
        expect((await refundOf(order)).status).toBe('CLOSED');
      },
    );

    it('is neither applied nor flagged again, and a late rejection does not undo it', async () => {
      const order = await deliveredOrder({ channel: 'SHOPEE' });
      const told = await report(order, 'REJECTED');
      const at = (minutes: number) => new Date(Date.now() + minutes * MINUTE);
      await tell(order, told, at(-10));
      const paid = { ...told, status: 'REFUNDED' as const };
      await tell(order, paid, at(-5));
      const { body } = await admin.get(`/admin/orders/${order.id}`);
      const { code, facts } = body.attention[0];
      const factIds = facts.map(({ id }: { id: string }) => id);
      ok(await act(`orders/${order.id}/acknowledge`, { codes: [{ code, factIds }] }));
      const before = await refundOf(order);
      await db.outboxEvent.deleteMany();
      await Promise.all([1, 2, 3].map((minutes) => tell(order, paid, at(-minutes))));
      await tell(order, told, at(-6));
      const read = { reportedAt: expect.any(Date), updatedAt: expect.any(Date) };
      expect(await refundOf(order)).toEqual({ ...before, ...read });
      expect(await codesOf(order)).toEqual([]);
      expect(await db.attentionFact.count()).toBe(1);
      expect(await db.outboxEvent.count()).toBe(0);
    });

    it('at once with its rejection ends refunded, whichever comes first', async () => {
      const order = await deliveredOrder({ channel: 'SHOPEE' });
      const told = await report(order, 'REQUESTED');
      await tell(order, told);
      const now = Date.now();
      await Promise.all([
        tell(order, { ...told, status: 'REJECTED' }, new Date(now)),
        tell(order, { ...told, status: 'REFUNDED' }, new Date(now + 1)),
        tell(order, { ...told, status: 'REFUNDED' }, new Date(now + 2)),
      ]);
      expect((await refundOf(order)).status).toBe('BUYER_REFUNDED');
      expect(await activeLines(order)).toHaveLength(1);
      expect(await statusesOf(order)).toEqual(['REFUNDED']);
    });

    it('asks staff again which unit it is', async () => {
      const order = await deliveredOrder({ channel: 'SHOPEE', quantity: 3 });
      const told = await report(order, 'REQUESTED');
      const { id } = (await tell(order, told))!;
      const unitIds = (await unitsOf(order)).map((unit) => unit.id);
      const confirm = (index: number) =>
        act(`refunds/${id}/confirm-units`, { unitIds: [unitIds[index]] }, operations);
      ok(await confirm(0));
      await tell(order, { ...told, status: 'REJECTED' });
      await tell(order, { ...told, status: 'REFUNDED' });
      expect(await statusesOf(order)).toEqual(Array(3).fill('DELIVERED'));
      expect(await activeLines(order)).toMatchObject([{ unitId: null }]);
      expect(await codesOf(order)).toEqual(['REFUND_CONFLICT', 'REFUND_NEEDS_UNIT']);
      ok(await confirm(2));
      expect(await statusesOf(order)).toEqual(['DELIVERED', 'DELIVERED', 'REFUNDED']);
      expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
    });

    it('takes units that were bought and delivered in the meantime', async () => {
      const order = await unsentOrder({ channel: 'SHOPEE' });
      const told = await report(order, 'REQUESTED');
      await tell(order, told);
      await jobs();
      expect(await mocks.orders()).toEqual([]);
      await tell(order, { ...told, status: 'WITHDRAWN' });
      await settle(async () => expect(await statusesOf(order)).toEqual(['DELIVERED']));
      await tell(order, { ...told, status: 'REFUNDED' });
      expect(await statusesOf(order)).toEqual(['REFUNDED']);
      expect(await line(order)).toMatchObject({ creditStatus: 'PENDING' });
    });

    it('is only flagged if its units are in another refund by now', async () => {
      const order = await deliveredOrder({ channel: 'SHOPEE' });
      const told = await report(order, 'REJECTED');
      await tell(order, told);
      const other = await report(order, 'REQUESTED');
      await tell(order, other);
      const before = await refundsOf(order);
      await tell(order, { ...told, status: 'REFUNDED' });
      await tell(order, { ...told, status: 'REFUNDED' });
      expect(await refundsOf(order)).toEqual(before);
      expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
      // Once that one is off, the next report of it takes its effect.
      await tell(order, { ...other, status: 'WITHDRAWN' });
      await tell(order, { ...told, status: 'REFUNDED' });
      expect(await statusesOf(order)).toEqual(['REFUNDED']);
    });

    it('still flags a request for it only', async () => {
      const order = await deliveredOrder({ channel: 'SHOPEE' });
      const told = await report(order, 'REJECTED');
      await tell(order, told);
      await tell(order, { ...told, status: 'REQUESTED' });
      expect((await refundOf(order)).status).toBe('REJECTED');
      expect(await activeLines(order)).toEqual([]);
      expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
    });

    it.each([
      ['open', true],
      ['open', false],
      ['closed', true],
      ['closed', false],
    ])('for one line, when the paid one is %s (refused line reported before: %s)', async (state, isKnown) => {
      const order = await deliveredOrder({ channel: 'LAZADA', quantity: 2 });
      const both = await report(order, 'REQUESTED', { items: [{ index: 0 }, { index: 1 }] });
      if (isKnown) await tell(order, both);
      await tell(order, { ...both, status: 'REFUNDED', lines: [both.lines[0]!] });
      expect(await statusesOf(order)).toEqual(['REFUNDED', 'DELIVERED']);
      const first = (await activeLines(order))[0]!;
      if (state === 'closed') ok(await credit(first.id, '1.00'));
      const { decidedAt, buyerRefundedAt } = await refundOf(order);
      expect(await codesOf(order)).toEqual([]);

      await tell(order, { ...both, status: 'REFUNDED' });
      expect(await statusesOf(order)).toEqual(['REFUNDED', 'REFUNDED']);
      // Finance finds the new credit only in a refund that is open.
      expect(await refundOf(order)).toMatchObject({ status: 'BUYER_REFUNDED', decidedAt, buyerRefundedAt });
      expect((await activeLines(order)).map((each) => [each.id === first.id, each.creditStatus])).toEqual([
        [true, state === 'closed' ? 'RECORDED' : 'PENDING'],
        [false, 'PENDING'],
      ]);
      expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
      expect(await audits('refund.lines_added')).toHaveLength(1);
      await tell(order, { ...both, status: 'REFUNDED' });
      expect(await activeLines(order)).toHaveLength(2);
      expect(await audits('refund.lines_added')).toHaveLength(1);
    });

    it('for fewer lines than were paid is only flagged', async () => {
      const order = await deliveredOrder({ channel: 'LAZADA', quantity: 2 });
      const both = await report(order, 'REFUNDED', { items: [{ index: 0 }, { index: 1 }] });
      await tell(order, both);
      const before = await refundOf(order);
      await tell(order, { ...both, lines: [both.lines[1]!] });
      expect(await refundOf(order)).toEqual(before);
      expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
    });
  });

  it('ignores what was read before the newest state', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE' });
    const told = await report(order, 'REFUNDED');
    const early = new Date(Date.now() - 1000);
    await tell(order, told, new Date());
    await tell(order, { ...told, status: 'REQUESTED' }, early);
    expect((await refundOf(order)).status).toBe('BUYER_REFUNDED');
    expect(await codesOf(order)).toEqual([]);
  });

  it('never refunds more units than the item has', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE', quantity: 2 });
    await tell(order, await report(order, 'REQUESTED', { items: [{ quantity: 2 }] }));
    expect(await tell(order, await report(order, 'REFUNDED'))).toBeNull();
    expect((await refundOf(order)).lines).toHaveLength(2);
    expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
  });

  it('for a line that the order does not have is flagged, and not stored', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE' });
    const told = await report(order, 'REFUNDED');
    told.lines[0]!.externalLineId = 'OTHER';
    expect(await tell(order, told)).toBeNull();
    expect(await db.refund.count()).toBe(0);
    expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
  });

  it('that pays for one line only lets the refused one go on', async () => {
    const order = await deliveredOrder({ channel: 'LAZADA', quantity: 2 });
    const told = await report(order, 'REQUESTED', { items: [{ index: 0 }, { index: 1 }] });
    await tell(order, told);
    expect(await holdsOf(order)).toEqual([true, true]);
    await tell(order, { ...told, status: 'REFUNDED', lines: [told.lines[0]!] });
    expect(await statusesOf(order)).toEqual(['REFUNDED', 'DELIVERED']);
    expect(await holdsOf(order)).toEqual([true, false]);
    expect(await line(order)).toMatchObject({ buyerRefundMyr: PRICE });
  });

  it('leaves on record which unit it ended by itself', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE' });
    const { id } = (await tell(order, await report(order, 'REFUNDED')))!;
    const [unit] = await unitsOf(order);
    const { id: lineId } = await line(order);
    expect(await audits('refund.auto_confirm_units')).toMatchObject([
      {
        actorId: null,
        entityId: order.id,
        after: { refundId: id, lines: [{ lineId, unitId: unit!.id }] },
      },
    ]);
    await tell(order, await report(order, 'REFUNDED'));
    expect(await audits('refund.auto_confirm_units')).toHaveLength(1);
  });

  it('corrects its amounts, also after the end', async () => {
    const order = await deliveredOrder({ channel: 'LAZADA' });
    const told = await report(order, 'REFUNDED');
    await tell(order, told);
    await credit((await line(order)).id, '0');
    expect((await refundOf(order)).status).toBe('CLOSED');
    await tell(order, { ...told, lines: [{ ...told.lines[0]!, amountMyr: money('12.00') }] });
    expect(await line(order)).toMatchObject({ buyerRefundMyr: '12.00', creditStatus: 'RECORDED' });
    expect((await refundOf(order)).status).toBe('CLOSED');
    expect(await codesOf(order)).toEqual([]);
  });

  it('for an item with an unknown SKU ends it without a purchase', async () => {
    const order = await unsentOrder({
      channel: 'SHOPEE',
      items: [
        { externalLineId: '1', sku: skuOf('SHOPEE'), title: '', unitPriceMyr: money(PRICE), quantity: 1 },
        { externalLineId: '2', sku: 'NO-SUCH-SKU', title: '', unitPriceMyr: money('9.00'), quantity: 2 },
      ],
    });
    await settle(async () => expect(await statusesOf(order)).toEqual(['DELIVERED']));
    expect(await codesOf(order)).toEqual(['UNKNOWN_SKU']);
    const told = await report(order, 'REQUESTED', { items: [{ index: 1, quantity: 2, amount: '18.00' }] });
    await tell(order, told);
    expect(await codesOf(order)).toEqual(['UNKNOWN_SKU']);
    await tell(order, { ...told, status: 'REFUNDED' });
    expect(await statusesOf(order)).toEqual(['DELIVERED', 'CANCELLED', 'CANCELLED']);
    expect(await refundOf(order)).toMatchObject({ status: 'CLOSED' });
    expect(await orderOf(order)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
    expect(await events('order.fulfilled')).toEqual([order.id]);
  });

  it('for an unknown SKU that is withdrawn lets staff identify it', async () => {
    const order = await unsentOrder({
      channel: 'SHOPEE',
      items: [
        { externalLineId: '1', sku: 'NO-SUCH-SKU', title: '', unitPriceMyr: money(PRICE), quantity: 2 },
      ],
    });
    const told = await report(order, 'REQUESTED', { items: [{ quantity: 2 }] });
    await tell(order, told);
    await tell(order, { ...told, status: 'WITHDRAWN' });
    const item = await db.orderItem.findFirstOrThrow();
    const { id: productId } = await db.providerProduct.findUniqueOrThrow({
      where: { productCode: PRODUCT_CODE },
    });
    ok(await act(`orders/${order.id}/items/${item.id}/identify`, { productId }));
    await settle(async () => expect(await statusesOf(order)).toEqual(['DELIVERED', 'DELIVERED']));
  });

  it('settles an order that was first seen late', async () => {
    const order = await unsentOrder({ channel: 'SHOPEE', isLate: true });
    await tell(order, await report(order, 'REFUNDED'));
    expect(await orderOf(order)).toMatchObject({ status: 'CANCELLED', attentionReason: null });
    expect((await refundOf(order)).status).toBe('CLOSED');
  });
});

describe('a refund that does not say which unit', () => {
  /** Units: delivered, waiting for its eSIM, not sent. */
  const mixed = async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE', quantity: 3 });
    const units = await unitsOf(order);
    await db.esimUnit.update({ where: { id: units[1]!.id }, data: { status: 'PURCHASING', deliveredAt: null } });
    await db.esimPurchase.update({
      where: { id: units[1]!.purchases[0]!.id },
      data: { status: 'SUBMITTED', iccid: null, qrCode: null },
    });
    await db.esimUnit.update({ where: { id: units[2]!.id }, data: { status: 'PENDING', deliveredAt: null } });
    await db.esimPurchase.update({
      where: { id: units[2]!.purchases[0]!.id },
      data: { status: 'CREATED', iccid: null, qrCode: null, providerOrderNo: null },
    });
    return { order, ids: units.map(({ id }) => id) };
  };
  const confirm = (id: string, unitIds: string[]) =>
    act(`refunds/${id}/confirm-units`, { unitIds }, operations);

  it('holds the undelivered ones, shows the delivered, and suggests the least used', async () => {
    const { order, ids } = await mixed();
    await tell(order, await report(order, 'REQUESTED'));
    expect(await holdsOf(order)).toEqual([false, true, true]);
    expect((await page(order)).units[0]).toMatchObject({ status: 'ready', qrCode: expect.any(String) });
    expect(await codesOf(order)).toEqual(['REFUND_NEEDS_UNIT']);
    const { id } = await refundOf(order);
    expect((await detail(id)).unitsToConfirm).toMatchObject([{ count: 1, suggestedUnitIds: [ids[2]] }]);

    // Staff know better: it is the delivered one.
    ok(await confirm(id, [ids[0]!]));
    expect(await holdsOf(order)).toEqual([true, false, false]);
    expect(await codesOf(order)).toEqual([]);
    expect(await line(order)).toMatchObject({ unitId: ids[0], usageDueAt: expect.any(Date) });
    expect((await page(order)).units[0]).toEqual({ status: 'on_hold', qrCode: null });
    const purchases = (await unitsOf(order)).map((unit) => unit.purchases[0]!.id);
    expect(await events('purchase.check')).toContain(purchases[1]);
    expect(await events('purchase.requested')).toContain(purchases[2]);
    expect(await confirm(id, [ids[1]!])).toEqual(refused('NO_UNIT_TO_CONFIRM'));
  });

  it('takes its effect with the unit if the money is already back', async () => {
    const { order, ids } = await mixed();
    await tell(order, await report(order, 'REFUNDED', { items: [{ amount: '15.00' }] }));
    expect(await refundOf(order)).toMatchObject({
      status: 'BUYER_REFUNDED',
      lines: [{ unitId: null, appliedAt: null }],
    });
    expect(await holdsOf(order)).toEqual([false, true, true]);
    const { id } = await refundOf(order);
    ok(await confirm(id, [ids[2]!]));
    expect(await statusesOf(order)).toEqual(['DELIVERED', 'PURCHASING', 'CANCELLED']);
    expect(await holdsOf(order)).toEqual([false, false, true]);
    expect(await refundOf(order)).toMatchObject({ status: 'CLOSED' });
    expect(await line(order)).toMatchObject({ buyerRefundMyr: '15.00', creditStatus: 'NOT_NEEDED' });
  });

  it('needs as many units as it has, none of another refund, and works once', async () => {
    const { order, ids } = await mixed();
    await tell(order, await report(order, 'REQUESTED'));
    const { id } = await refundOf(order);
    const wrong = refused('UNITS_DO_NOT_FIT');
    expect(await confirm(id, [ids[0]!, ids[1]!])).toEqual(wrong);
    expect(await confirm(id, [UNKNOWN_ID])).toEqual(wrong);
    const replies = await Promise.all([confirm(id, [ids[0]!]), confirm(id, [ids[1]!])]);
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);

    const second = (await tell(order, await report(order, 'REQUESTED')))!;
    const { unitId } = await db.refundLine.findFirstOrThrow({ where: { refundId: id } });
    expect(await confirm(second.id, [unitId!])).toEqual(wrong);
  });

  it('keeps the units held for another refund of the same kind', async () => {
    const { order } = await mixed();
    const [a, b] = [await report(order, 'REQUESTED'), await report(order, 'REQUESTED')];
    await tell(order, a);
    await tell(order, b);
    await tell(order, { ...a, status: 'WITHDRAWN' });
    expect(await holdsOf(order)).toEqual([false, true, true]);
    expect(await codesOf(order)).toEqual(['REFUND_NEEDS_UNIT']);
    await tell(order, { ...b, status: 'WITHDRAWN' });
    expect(await holdsOf(order)).toEqual([false, false, false]);
    expect(await codesOf(order)).toEqual([]);
  });

  describe('and gets smaller', () => {
    const report3 = (order: TestOrder) => report(order, 'REQUESTED', { items: [{ quantity: 3 }] });
    const paid = async (order: TestOrder, id: string, quantity: number) =>
      tell(order, await report(order, 'REFUNDED', { id, items: [{ quantity, amount: '20.00' }] }));

    it.each([1, 2])('from 3 units to %d asks staff which are meant', async (quantity) => {
      const order = await deliveredOrder({ channel: 'SHOPEE', quantity: 3 });
      const told = await report3(order);
      await tell(order, told);
      await jobs();
      expect(await holdsOf(order)).toEqual([true, true, true]);
      await paid(order, told.externalRefundId, quantity);

      expect(await statusesOf(order)).toEqual(Array(3).fill('DELIVERED'));
      expect(await holdsOf(order)).toEqual([false, false, false]);
      expect((await page(order)).units.filter(({ qrCode }) => qrCode)).toHaveLength(3);
      expect(await codesOf(order)).toEqual(['REFUND_NEEDS_UNIT']);
      const refund = await refundOf(order);
      const active = refund.lines.filter((each) => each.active);
      // Nothing that was found out about the units named before.
      expect(active).toEqual(
        Array(quantity).fill(
          expect.objectContaining({
            unitId: null,
            appliedAt: null,
            usageAtRequest: 'UNKNOWN',
            usageCheckedAt: null,
            usageDueAt: null,
            profileState: null,
          }),
        ),
      );
      const ids = (await unitsOf(order)).map(({ id }) => id);
      ok(await confirm(refund.id, ids.slice(3 - quantity)));
      expect(await statusesOf(order)).toEqual(
        ids.map((_, index) => (index < 3 - quantity ? 'DELIVERED' : 'REFUNDED')),
      );
      expect(await codesOf(order)).toEqual([]);
    });

    it('holds all that are not delivered until staff confirm', async () => {
      const order = await unsentOrder({ channel: 'SHOPEE', quantity: 3 });
      const told = await report3(order);
      await tell(order, told);
      await paid(order, told.externalRefundId, 1);
      expect(await statusesOf(order)).toEqual(Array(3).fill('PENDING'));
      expect(await holdsOf(order)).toEqual([true, true, true]);
      expect(await codesOf(order)).toEqual(['REFUND_NEEDS_UNIT']);
      const ids = (await unitsOf(order)).map(({ id }) => id);
      ok(await confirm((await refundOf(order)).id, [ids[1]!]));
      await settle(async () =>
        expect(await statusesOf(order)).toEqual(['DELIVERED', 'CANCELLED', 'DELIVERED']),
      );
    });

    it('asks again after staff had confirmed more units than were paid', async () => {
      const order = await deliveredOrder({ channel: 'SHOPEE', quantity: 3 });
      const told = await report(order, 'REQUESTED', { items: [{ quantity: 2 }] });
      const { id } = (await tell(order, told))!;
      const ids = (await unitsOf(order)).map((unit) => unit.id);
      ok(await confirm(id, [ids[0]!, ids[2]!]));
      await paid(order, told.externalRefundId, 1);
      expect(await statusesOf(order)).toEqual(Array(3).fill('DELIVERED'));
      expect(await codesOf(order)).toEqual(['REFUND_NEEDS_UNIT']);
      ok(await confirm(id, [ids[2]!]));
      expect(await statusesOf(order)).toEqual(['DELIVERED', 'DELIVERED', 'REFUNDED']);
      expect(await line(order)).toMatchObject({ unitId: ids[2], buyerRefundMyr: '20.00' });
    });
  });

  it.each(['order', 'item'])('needs no unit any more once its %s is cancelled unsent', async (what) => {
    const items = ['1', '2'].map((externalLineId, index) => ({
      externalLineId,
      sku: skuOf('SHOPEE'),
      title: '',
      unitPriceMyr: money(PRICE),
      quantity: 2 - index,
    }));
    const order = await unsentOrder({ channel: 'SHOPEE', items });
    await tell(order, await report(order, 'REFUNDED'));
    expect(await codesOf(order)).toEqual(['REFUND_NEEDS_UNIT']);
    await intake().upsert(
      what === 'order'
        ? { ...order.received, paymentState: 'CANCELLED' }
        : { ...order.received, items: [items[1]!], cancelledLineIds: ['1'] },
    );
    expect(await refundOf(order)).toMatchObject({ status: 'CLOSED', lines: [{ unitId: expect.any(String) }] });
    expect(await codesOf(order)).toEqual([]);
  });

  describe('and gets smaller once its unsent order is cancelled', () => {
    const cancel = (order: Awaited<ReturnType<typeof unsentOrder>>) =>
      intake().upsert({ ...order.received, paymentState: 'CANCELLED' });
    const asked = (order: TestOrder, quantity: number, id?: string) =>
      report(order, 'REQUESTED', { id, items: [{ quantity }] });
    const ended = (quantity: number) => ({
      status: 'CLOSED',
      units: quantity,
      kept: true,
      statuses: Array(3).fill('CANCELLED'),
      codes: [],
    });
    /** Pays for `quantity`. What comes of it, and whether the lines left have the units they had. */
    const payFor = async (order: TestOrder, id: string, quantity: number) => {
      const had = new Map((await refundOf(order)).lines.map((each) => [each.id, each.unitId]));
      expect([...had.values()]).not.toContain(null);
      await tell(order, await report(order, 'REFUNDED', { id, items: [{ quantity, amount: '20.00' }] }));
      const { status, lines } = await refundOf(order);
      const active = lines.filter((each) => each.active);
      return {
        status,
        units: new Set(active.map(({ unitId }) => unitId)).size,
        kept: active.length === quantity && active.every((each) => had.get(each.id) === each.unitId),
        statuses: await statusesOf(order),
        codes: await codesOf(order),
      };
    };

    it.each([1, 2])('is saved for %d of 3 units', async (quantity) => {
      const outcomes = await runInTurn(8, async () => {
        const order = await unsentOrder({ channel: 'SHOPEE', quantity: 3 });
        const told = await asked(order, 3);
        await tell(order, told);
        await cancel(order);
        return payFor(order, told.externalRefundId, quantity);
      });
      expect(outcomes).toEqual(Array(8).fill(ended(quantity)));
    });

    it.each([1, 2])('is saved for %d after staff had confirmed one and it grew', async (quantity) => {
      const outcomes = await runInTurn(4, async () => {
        const order = await unsentOrder({ channel: 'SHOPEE', quantity: 3 });
        const told = await asked(order, 1);
        const { id } = (await tell(order, told))!;
        ok(await confirm(id, [(await unitsOf(order))[1]!.id]));
        await tell(order, await asked(order, 3, told.externalRefundId));
        await cancel(order);
        return payFor(order, told.externalRefundId, quantity);
      });
      expect(outcomes).toEqual(Array(4).fill(ended(quantity)));
    });

    it('gives a unit of a refund that is off to another refund', async () => {
      const outcomes = await runInTurn(6, async (round) => {
        const order = await unsentOrder({ channel: 'SHOPEE', quantity: 3 });
        // The other refund is the older one in every second round.
        const other = await asked(order, 1);
        if (round % 2) await tell(order, other);
        const told = await asked(order, 1);
        const { id } = (await tell(order, told))!;
        const [first] = await unitsOf(order);
        ok(await confirm(id, [first!.id]));
        if (round % 2 === 0) await tell(order, other);
        await tell(order, await asked(order, 2, told.externalRefundId));
        await cancel(order);
        expect(await codesOf(order)).toEqual(['REFUND_NEEDS_UNIT']);
        await tell(order, { ...told, status: 'REJECTED' });
        const active = (await refundsOf(order)).flatMap(({ lines }) => lines.filter((l) => l.active));
        return [active.length, active[0]!.unitId === first!.id, await codesOf(order)];
      });
      expect(outcomes).toEqual(Array(6).fill([1, true, []]));
    });
  });

  it('still needs its unit after a cancellation that leaves a choice', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE', quantity: 2 });
    // The second one was never sent.
    await unsend((await unitsOf(order))[1]!);
    await tell(order, await report(order, 'REQUESTED'));
    await db.order.update({ where: { id: order.id }, data: { attentionReason: null } });
    await intake().upsert({ ...(await received(order)), paymentState: 'CANCELLED' });
    expect(await codesOf(order)).toContain('REFUND_NEEDS_UNIT');
  });

  it('knows the units when all of them are refunded', async () => {
    const { order } = await mixed();
    await tell(order, await report(order, 'REFUNDED', { items: [{ quantity: 3, amount: '51.84' }] }));
    expect(await statusesOf(order)).toEqual(['REFUNDED', 'REFUNDED', 'CANCELLED']);
    expect((await refundOf(order)).lines.map(({ creditStatus }) => creditStatus).sort()).toEqual([
      'NOT_NEEDED',
      'PENDING',
      'PENDING',
    ]);
  });
});

describe('a refund blocks only the units it covers', () => {
  const product = () =>
    db.providerProduct.findUniqueOrThrow({ where: { productCode: PRODUCT_CODE } });
  const items = (...skus: [sku: string, quantity: number][]) =>
    skus.map(([sku, quantity], index) => ({
      externalLineId: String(index + 1),
      sku,
      title: '',
      unitPriceMyr: money(PRICE),
      quantity,
    }));
  const identify = async (order: TestOrder, externalLineId = '1') => {
    const item = await db.orderItem.findFirstOrThrow({ where: { orderId: order.id, externalLineId } });
    const { id: productId } = await product();
    return act(`orders/${order.id}/items/${item.id}/identify`, { productId }, operations);
  };
  const buy = (order: TestOrder) => act(`orders/${order.id}/buy-held-units`, {}, operations);
  const attention = async (order: TestOrder) =>
    (await admin.get(`/admin/orders/${order.id}`)).body.attention as {
      code: string;
      facts: { id: string }[];
      actions: string[];
    }[];
  const close = async (order: TestOrder) => {
    const factIds = (await attention(order)).flatMap(({ facts }) => facts.map(({ id }) => id));
    return act(`orders/${order.id}/close-held-units`, { reason: 'Served by hand', factIds }, operations);
  };
  const confirm = (id: string, unitIds: string[]) =>
    act(`refunds/${id}/confirm-units`, { unitIds }, operations);
  const purchasesOf = async (order: TestOrder) =>
    (await unitsOf(order)).map(({ purchases }) => purchases.map(({ status }) => status));
  /** Three units, first seen late, with a refund of one of them. */
  const late = async () => {
    const order = await unsentOrder({ channel: 'SHOPEE', quantity: 3, isLate: true });
    const told = await report(order, 'REQUESTED');
    const { id } = (await tell(order, told))!;
    return { order, told, id, unitIds: (await unitsOf(order)).map((unit) => unit.id) };
  };

  it('all of the item until staff say which is meant, and then the others go on', async () => {
    const order = await unsentOrder({ channel: 'SHOPEE', quantity: 3 });
    const told = await report(order, 'REQUESTED');
    const { id } = (await tell(order, told))!;
    await jobs();
    expect(await statusesOf(order)).toEqual(Array(3).fill('PENDING'));
    ok(await confirm(id, [(await unitsOf(order))[1]!.id]));
    await settle(async () =>
      expect(await statusesOf(order)).toEqual(['DELIVERED', 'PENDING', 'DELIVERED']),
    );
    await tell(order, { ...told, status: 'WITHDRAWN' });
    await settle(async () => expect(await statusesOf(order)).toEqual(Array(3).fill('DELIVERED')));
    expect(await codesOf(order)).toEqual([]);
  });

  it('in an order first seen late, whose other units staff buy', async () => {
    const { order, told, id, unitIds } = await late();
    // Any of them may be meant.
    expect(await buy(order)).toEqual(refused('ORDER_HAS_REFUND'));
    expect(await close(order)).toEqual(refused('ORDER_HAS_REFUND'));
    expect((await attention(order)).map(({ actions }) => actions)).toEqual([[], []]);
    ok(await confirm(id, [unitIds[0]!]));
    ok(await buy(order));
    expect(await purchasesOf(order)).toEqual([[], ['CREATED'], ['CREATED']]);
    expect(await holdsOf(order)).toEqual([true, false, false]);
    expect(await attention(order)).toMatchObject([{ code: 'FIRST_SEEN_LATE', actions: [] }]);
    expect(await buy(order)).toEqual(refused('ORDER_HAS_REFUND'));

    // Back with staff, who can still decide about it.
    await tell(order, { ...told, status: 'WITHDRAWN' });
    expect(await holdsOf(order)).toEqual([true, false, false]);
    expect(await attention(order)).toMatchObject([
      { code: 'FIRST_SEEN_LATE', actions: ['buy-held-units', 'close-held-units'] },
    ]);
    ok(await buy(order));
    expect(await codesOf(order)).toEqual([]);
    await settle(async () => expect(await statusesOf(order)).toEqual(Array(3).fill('DELIVERED')));
  });

  it('also when staff close the others without buying', async () => {
    const { order, told, id, unitIds } = await late();
    ok(await confirm(id, [unitIds[0]!]));
    ok(await close(order));
    expect(await statusesOf(order)).toEqual(['PENDING', 'CANCELLED', 'CANCELLED']);
    expect(await attention(order)).toMatchObject([{ code: 'FIRST_SEEN_LATE', actions: [] }]);
    await tell(order, { ...told, status: 'REJECTED' });
    expect(await attention(order)).toMatchObject([
      { code: 'FIRST_SEEN_LATE', actions: ['buy-held-units', 'close-held-units'] },
    ]);
    ok(await close(order));
    expect(await orderOf(order)).toMatchObject({ status: 'CANCELLED', attentionReason: null });
  });

  it('and a late order is settled with it once the rest is bought', async () => {
    const { order, told, id, unitIds } = await late();
    ok(await confirm(id, [unitIds[0]!]));
    ok(await buy(order));
    await tell(order, { ...told, status: 'REFUNDED' });
    expect(await statusesOf(order)).toEqual(['CANCELLED', 'PENDING', 'PENDING']);
    expect(await codesOf(order)).toEqual([]);
  });

  it('keeps a changed order open while one of them is held', async () => {
    const unpaid = await unsentOrder({
      channel: 'SHOPEE',
      quantity: 2,
      paymentState: 'UNPAID',
      paidAt: null,
    });
    const told = await report(unpaid, 'REQUESTED');
    const { id } = (await tell(unpaid, told))!;
    ok(await confirm(id, [(await unitsOf(unpaid))[0]!.id]));
    await intake().upsert({
      ...unpaid.received,
      paymentState: 'PAID',
      paidAt: new Date(),
      items: items([skuOf('SHOPEE'), 3]),
    });
    ok(await buy(unpaid));
    const [changed] = await attention(unpaid);
    expect(changed).toMatchObject({ code: 'ORDER_CHANGED', actions: [] });
    const codes = [{ code: 'ORDER_CHANGED', factIds: changed!.facts.map((fact) => fact.id) }];
    expect(await act(`orders/${unpaid.id}/acknowledge`, { codes })).toEqual(refused('CODE_NEEDS_WORK'));
    await tell(unpaid, { ...told, status: 'REFUNDED' });
    ok(await act(`orders/${unpaid.id}/acknowledge`, { codes }));
    expect(await codesOf(unpaid)).toEqual([]);
  });

  describe('of an item with an unknown SKU', () => {
    /** Unit 1 of 3 is in an open refund. */
    const identified = async (data: Partial<NormalisedOrder> = {}) => {
      const order = await unsentOrder({ channel: 'SHOPEE', items: items(['NEW-1', 3]), ...data });
      const told = await report(order, 'REQUESTED');
      const { id } = (await tell(order, told))!;
      expect(await identify(order)).toEqual(refused('ORDER_HAS_REFUND'));
      ok(await confirm(id, [(await unitsOf(order))[0]!.id]));
      const { purchaseIds } = ok(await identify(order)) as unknown as { purchaseIds: string[] };
      return { order, told, id, purchaseIds };
    };

    it('is bought with the others, but not sent before the refund is withdrawn', async () => {
      const { order, told, purchaseIds } = await identified();
      expect(purchaseIds).toHaveLength(3);
      const [covered] = (await unitsOf(order))[0]!.purchases;
      expect(await events('purchase.requested')).not.toContain(covered!.id);
      expect(await codesOf(order)).toEqual([]);
      await settle(async () =>
        expect(await statusesOf(order)).toEqual(['PENDING', 'DELIVERED', 'DELIVERED']),
      );
      expect(await holdsOf(order)).toEqual([true, false, false]);
      expect(await mocks.orders()).toHaveLength(2);
      await tell(order, { ...told, status: 'WITHDRAWN' });
      expect(await events('purchase.requested')).toContain(covered!.id);
      await settle(async () => expect(await statusesOf(order)).toEqual(Array(3).fill('DELIVERED')));
    });

    it('is cancelled with its purchase once the refund is completed', async () => {
      const { order, told } = await identified();
      await tell(order, { ...told, status: 'REFUNDED' });
      await settle(async () =>
        expect(await statusesOf(order)).toEqual(['CANCELLED', 'DELIVERED', 'DELIVERED']),
      );
      expect(await purchasesOf(order)).toEqual([['CANCELLED'], ['SUCCEEDED'], ['SUCCEEDED']]);
      expect(await refundOf(order)).toMatchObject({ status: 'CLOSED' });
      expect(await mocks.orders()).toHaveLength(2);
    });

    it('waits for staff in a late order, also after the refund is withdrawn', async () => {
      const { order, told, purchaseIds } = await identified({ isLate: true });
      expect(purchaseIds).toEqual([]);
      expect(await holdsOf(order)).toEqual([true, true, true]);
      ok(await buy(order));
      expect(await purchasesOf(order)).toEqual([[], ['CREATED'], ['CREATED']]);
      await tell(order, { ...told, status: 'WITHDRAWN' });
      expect(await holdsOf(order)).toEqual([true, false, false]);
      expect(await codesOf(order)).toEqual(['FIRST_SEEN_LATE']);
      ok(await buy(order));
      await settle(async () => expect(await statusesOf(order)).toEqual(Array(3).fill('DELIVERED')));
      expect(await codesOf(order)).toEqual([]);
    });

    it('does not keep another item from being bought', async () => {
      const order = await unsentOrder({
        channel: 'SHOPEE',
        items: items(['NEW-1', 1], ['NEW-2', 1]),
      });
      await tell(order, await report(order, 'REQUESTED'));
      expect(await holdsOf(order)).toEqual([true]);
      ok(await identify(order, '2'));
      expect(await holdsOf(order)).toEqual([true, false]);
      expect(await purchasesOf(order)).toEqual([[], ['CREATED']]);
      expect(await codesOf(order)).toEqual(['UNKNOWN_SKU']);
    });

    it('nor in a late order that staff have decided to buy', async () => {
      const order = await unsentOrder({
        channel: 'SHOPEE',
        isLate: true,
        items: items([skuOf('SHOPEE'), 1], ['NEW-2', 1], ['NEW-3', 1]),
      });
      const told = await report(order, 'REQUESTED', { items: [{ index: 1 }] });
      await tell(order, told);
      ok(await buy(order));
      ok(await identify(order, '3'));
      expect(await holdsOf(order)).toEqual([false, true, false]);
      expect(await purchasesOf(order)).toEqual([['CREATED'], [], ['CREATED']]);
      await tell(order, { ...told, status: 'REFUNDED' });
      expect(await codesOf(order)).toEqual([]);
    });

    it('nor when a covered unit of another item still waits for staff', async () => {
      const order = await unsentOrder({
        channel: 'SHOPEE',
        isLate: true,
        items: items([skuOf('SHOPEE'), 2], ['NEW-2', 1]),
      });
      const told = await report(order, 'REQUESTED');
      const { id } = (await tell(order, told))!;
      ok(await confirm(id, [(await unitsOf(order))[0]!.id]));
      ok(await buy(order));
      ok(await identify(order, '2'));
      expect(await holdsOf(order)).toEqual([true, false, false]);
      expect(await purchasesOf(order)).toEqual([[], ['CREATED'], ['CREATED']]);
      await tell(order, { ...told, status: 'WITHDRAWN' });
      expect(await attention(order)).toMatchObject([
        { code: 'FIRST_SEEN_LATE', actions: ['buy-held-units', 'close-held-units'] },
      ]);
    });

    it('still waits for staff itself if it was held at the payment', async () => {
      const unpaid = await unsentOrder({
        channel: 'SHOPEE',
        paymentState: 'UNPAID',
        paidAt: null,
        items: items([skuOf('SHOPEE'), 1], ['NEW-2', 2]),
      });
      const told = await report(unpaid, 'REQUESTED', { items: [{ index: 1 }] });
      const { id } = (await tell(unpaid, told))!;
      await intake().upsert({ ...unpaid.received, paymentState: 'PAID', paidAt: new Date(), isLate: true });
      ok(await confirm(id, [(await unitsOf(unpaid))[1]!.id]));
      ok(await buy(unpaid));
      ok(await identify(unpaid, '2'));
      expect(await holdsOf(unpaid)).toEqual([false, true, false]);
      expect(await purchasesOf(unpaid)).toEqual([['CREATED'], [], ['CREATED']]);
      await tell(unpaid, { ...told, status: 'WITHDRAWN' });
      expect(await codesOf(unpaid)).toEqual(['FIRST_SEEN_LATE']);
      ok(await buy(unpaid));
      expect(await codesOf(unpaid)).toEqual([]);
      await settle(async () => expect(await statusesOf(unpaid)).toEqual(Array(3).fill('DELIVERED')));
    });

    it('is not closed without buying', async () => {
      const order = await unsentOrder({ channel: 'SHOPEE', items: items(['NEW-1', 1]) });
      const told = await report(order, 'REQUESTED');
      await tell(order, told);
      expect(await close(order)).toEqual(refused('ORDER_HAS_REFUND'));
      await tell(order, { ...told, status: 'WITHDRAWN' });
      ok(await identify(order));
      await settle(async () => expect(await statusesOf(order)).toEqual(['DELIVERED']));
    });
  });

  it('whichever of buying and the refund comes first', async () => {
    const outcomes = await runInTurn(10, async (round) => {
      const sku = skuOf('SHOPEE');
      const order = await unsentOrder({
        channel: 'SHOPEE',
        isLate: true,
        items: items([sku, 1], [sku, 1], [sku, 1]),
      });
      const told = await report(order, round % 4 < 2 ? 'REFUNDED' : 'REQUESTED');
      const refund = () => tell(order, told);
      const [bought] = round % 2
        ? await Promise.all([buy(order), refund()])
        : (await Promise.all([refund(), buy(order)])).reverse();
      ok(bought as Awaited<ReturnType<typeof buy>>);
      await jobs();
      const before = await statusesOf(order);
      await tell(order, { ...told, status: 'REFUNDED' });
      await jobs();
      return [before.slice(1), before[0] === 'DELIVERED', await statusesOf(order), await codesOf(order)];
    });
    expect(outcomes).toEqual(
      Array(10).fill([
        ['DELIVERED', 'DELIVERED'],
        false,
        ['CANCELLED', 'DELIVERED', 'DELIVERED'],
        [],
      ]),
    );
    expect(await mocks.orders()).toHaveLength(20);
  });
});

describe('an order cancelled after we had bought', () => {
  const cancelled = async (channel: 'SHOPEE' | 'LAZADA', quantity = 1) => {
    const order = await deliveredOrder({ channel, quantity });
    await intake().upsert({ ...(await received(order)), paymentState: 'CANCELLED' });
    await jobs();
    return order;
  };

  it.each(MARKETPLACES)('%s: gets a refund that an admin settles', async (channel) => {
    const order = await cancelled(channel, 2);
    expect(await codesOf(order)).toEqual(['CANCELLED_AFTER_PURCHASE']);
    const refund = await refundOf(order);
    expect(refund).toMatchObject({ status: 'REQUESTED', externalRefundId: null, requestKey: null });
    expect(refund.lines.map(({ buyerRefundMyr }) => buyerRefundMyr!.toFixed(2))).toEqual([PRICE, PRICE]);
    // Without it the order would wait for ever.
    expect(await act(`refunds/${refund.id}/reject`, { reason: 'No' })).toEqual(refused('ORDER_CANCELLED'));
    ok(await approve(refund.id, '10.00'));
    expect(await refundOf(order)).toMatchObject({ status: 'BUYER_REFUNDED', decidedById: admin.user.id });
    expect(await orderOf(order)).toMatchObject({ status: 'CANCELLED', attentionReason: null });
    expect((await page(order)).units).toEqual(Array(2).fill({ status: 'refunded', qrCode: null }));
  });

  it('leaves out units that were never sent, and those refunded before', async () => {
    const order = await unsentOrder({ channel: 'SHOPEE', quantity: 2 });
    await intake().upsert({ ...order.received, paymentState: 'CANCELLED' });
    expect(await db.refund.count()).toBe(0);
    expect(await orderOf(order)).toMatchObject({ status: 'CANCELLED', attentionReason: null });

    const refunded = await deliveredOrder({ channel: 'LAZADA', quantity: 2 });
    await tell(refunded, await report(refunded, 'REFUNDED', { items: [{ index: 0 }] }));
    await intake().upsert({ ...(await received(refunded)), paymentState: 'CANCELLED' });
    const own = (await refundsOf(refunded)).find((each) => each.externalRefundId === null)!;
    expect(own.lines.map(({ unitId }) => unitId)).toEqual([(await unitsOf(refunded))[1]!.id]);
  });

  it.each([
    ['REQUESTED', 'REQUESTED', ['CANCELLED_AFTER_PURCHASE']],
    ['REFUNDED', 'BUYER_REFUNDED', []],
  ] as const)('joins the marketplace refund that comes later as %s', async (status, after, codes) => {
    const order = await cancelled('SHOPEE', 2);
    const { id } = await refundOf(order);
    const told = await report(order, status, { items: [{ quantity: 2, amount: '30.01' }] });
    await tell(order, told);
    const refund = await refundOf(order);
    expect(refund).toMatchObject({ id, status: after, externalRefundId: told.externalRefundId });
    expect(refund.lines.map(({ buyerRefundMyr }) => buyerRefundMyr!.toFixed(2)).sort()).toEqual(['15.00', '15.01']);
    expect(await codesOf(order)).toEqual([...codes]);
    if (status === 'REQUESTED') {
      // From now on the marketplace decides.
      expect(await approve(id)).toEqual(refused('PLATFORM_DECIDES'));
      await tell(order, { ...told, status: 'REFUNDED' });
      expect(await codesOf(order)).toEqual([]);
    }
  });

  it('joins it also after an admin settled it, and its amounts win', async () => {
    const order = await cancelled('LAZADA');
    const { id } = await refundOf(order);
    ok(await approve(id, '1.00'));
    const told = await report(order, 'REQUESTED');
    await tell(order, told);
    expect(await refundOf(order)).toMatchObject({ id, status: 'BUYER_REFUNDED' });
    await tell(order, { ...told, status: 'REFUNDED' });
    expect(await line(order)).toMatchObject({ buyerRefundMyr: PRICE });
    expect(await codesOf(order)).toEqual([]);
    ok(await credit((await line(order)).id, '0.10'));
    expect((await refundOf(order)).status).toBe('CLOSED');
    await tell(order, { ...told, status: 'REJECTED' });
    expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
  });

  it('shares the units if the marketplace names only some of them', async () => {
    const order = await cancelled('LAZADA', 3);
    const own = await refundOf(order);
    await tell(order, await report(order, 'REFUNDED', { items: [{ index: 1 }] }));
    const refunds = await refundsOf(order);
    expect(refunds).toHaveLength(2);
    const units = await unitsOf(order);
    const theirs = refunds.find(({ id }) => id !== own.id)!;
    expect(theirs).toMatchObject({ status: 'BUYER_REFUNDED', lines: [{ unitId: units[1]!.id }] });
    const left = refunds.find(({ id }) => id === own.id)!;
    expect(left.lines.map(({ unitId }) => unitId).sort()).toEqual([units[0]!.id, units[2]!.id].sort());
    expect(await codesOf(order)).toEqual(['CANCELLED_AFTER_PURCHASE']);
    await approve(own.id);
    expect(await codesOf(order)).toEqual([]);
    expect(await db.refundLine.count()).toBe(3);
  });

  describe('that an admin has settled in part', () => {
    /** Shopee refunds both units. We had bought only the first, and an admin has settled it. */
    const settledInPart = async () => {
      const order = await deliveredOrder({ channel: 'SHOPEE', quantity: 2 });
      const [first, second] = await unitsOf(order);
      await unsend(second!);
      await intake().upsert({ ...(await received(order)), paymentState: 'CANCELLED' });
      await jobs();
      const { id } = await refundOf(order);
      ok(await approve(id, '10.00'));
      const own = await refundOf(order);
      expect(own).toMatchObject({ status: 'BUYER_REFUNDED', lines: [{ unitId: first!.id }] });
      const told = await report(order, 'REQUESTED', { items: [{ quantity: 2, amount: '30.00' }] });
      await tell(order, told);
      return { order, own, told, unitIds: [first!.id, second!.id] };
    };
    const byKey = async (order: TestOrder) => {
      const refunds = await refundsOf(order);
      return {
        ours: refunds.filter(({ externalRefundId }) => externalRefundId === null),
        theirs: refunds.filter(({ externalRefundId }) => externalRefundId !== null),
      };
    };

    it('keeps that, and the marketplace asks for the rest only', async () => {
      const { order, own, told, unitIds } = await settledInPart();
      const check = async () => {
        const { ours, theirs } = await byKey(order);
        expect(ours).toEqual([own]);
        expect(theirs).toMatchObject([
          { status: 'REQUESTED', externalRefundId: told.externalRefundId, lines: [{ unitId: unitIds[1] }] },
        ]);
      };
      await check();
      await tell(order, told);
      await check();
      expect(await codesOf(order)).toEqual([]);
    });

    it.each(['REJECTED', 'WITHDRAWN'] as const)('keeps it also once the rest is %s', async (status) => {
      const { order, own, told } = await settledInPart();
      await tell(order, { ...told, status });
      const { ours, theirs } = await byKey(order);
      expect(ours).toEqual([own]);
      expect(theirs).toMatchObject([{ status, lines: [{ active: false }] }]);
      expect(await statusesOf(order)).toEqual(['REFUNDED', 'CANCELLED']);
      expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
    });

    it('joins the refund of the marketplace once that is paid', async () => {
      const { order, own, told, unitIds } = await settledInPart();
      await tell(order, { ...told, status: 'REFUNDED' });
      const refund = await refundOf(order);
      expect(refund).toMatchObject({ status: 'BUYER_REFUNDED', externalRefundId: told.externalRefundId });
      expect(refund.lines.map(({ unitId }) => unitId).sort()).toEqual([...unitIds].sort());
      expect(refund.lines.map(({ buyerRefundMyr }) => buyerRefundMyr!.toFixed(2))).toEqual(['15.00', '15.00']);
      const first = refund.lines.find(({ unitId }) => unitId === unitIds[0])!;
      expect(first).toMatchObject({ id: own.lines[0]!.id, appliedAt: own.lines[0]!.appliedAt });
      expect(await codesOf(order)).toEqual([]);
      ok(await credit(first.id, '1.00'));
      expect((await refundOf(order)).status).toBe('CLOSED');
    });

    it('flags a payment for one unit only, once', async () => {
      const { order, own, told } = await settledInPart();
      const paid = await report(order, 'REFUNDED', { id: told.externalRefundId });
      await tell(order, paid);
      expect((await byKey(order)).ours).toEqual([own]);
      expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
      const { attention } = (await admin.get(`/admin/orders/${order.id}`)).body;
      const [{ code, facts }] = attention;
      const factIds = facts.map(({ id }: { id: string }) => id);
      expect(factIds).toHaveLength(1);
      ok(await act(`orders/${order.id}/acknowledge`, { codes: [{ code, factIds }] }));
      await tell(order, paid);
      expect(await codesOf(order)).toEqual([]);
      expect(await db.attentionFact.count()).toBe(1);
    });

    it.each([true, false])('flags a payment for one of two that we settled (asked before: %s)', async (isAsked) => {
      const order = await cancelled('SHOPEE', 2);
      const own = await refundOf(order);
      ok(await approve(own.id));
      const told = await report(order, 'REQUESTED');
      if (isAsked) await tell(order, told);
      expect(await codesOf(order)).toEqual([]);
      await tell(order, { ...told, status: 'REFUNDED' });
      await tell(order, { ...told, status: 'REFUNDED' });
      expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
      expect(await db.attentionFact.count()).toBe(1);
    });

    it('does not flag an old payment that is read again', async () => {
      const order = await deliveredOrder({ channel: 'SHOPEE', quantity: 2 });
      const paid = await report(order, 'REFUNDED');
      const { id } = (await tell(order, paid))!;
      const unitIds = [(await unitsOf(order))[0]!.id];
      ok(await act(`refunds/${id}/confirm-units`, { unitIds }, operations));
      await intake().upsert({ ...(await received(order)), paymentState: 'CANCELLED' });
      await jobs();
      const own = (await refundsOf(order)).find(({ externalRefundId }) => externalRefundId === null)!;
      ok(await approve(own.id));
      await tell(order, paid);
      expect(await codesOf(order)).toEqual([]);
    });

    it('flags a request for more than we settled under its id, once per content', async () => {
      const order = await cancelled('LAZADA', 2);
      const own = await refundOf(order);
      ok(await approve(own.id));
      const both = await report(order, 'REQUESTED', { items: [{ index: 0 }, { index: 1 }] });
      await tell(order, { ...both, lines: [both.lines[0]!] });
      expect(await codesOf(order)).toEqual([]);
      const before = await refundsOf(order);
      await tell(order, both);
      await tell(order, both);
      expect(await refundsOf(order)).toEqual(before);
      expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
      expect(await db.attentionFact.count()).toBe(1);
      // The same units as before are no contradiction.
      await tell(order, { ...both, lines: [both.lines[0]!] });
      expect(await db.attentionFact.count()).toBe(1);
    });

    it('flags a rejection that it hears of first', async () => {
      const order = await cancelled('LAZADA');
      const own = await refundOf(order);
      ok(await approve(own.id));
      await tell(order, await report(order, 'REJECTED'));
      const { ours, theirs } = await byKey(order);
      expect(ours).toMatchObject([{ id: own.id, status: 'BUYER_REFUNDED' }]);
      expect(theirs).toMatchObject([{ status: 'REJECTED', lines: [] }]);
      expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
    });

    it('takes over the id only of what the marketplace names', async () => {
      const order = await cancelled('LAZADA', 2);
      const own = await refundOf(order);
      ok(await approve(own.id, '5.00'));
      const units = await unitsOf(order);
      const [a, b] = [
        await report(order, 'REQUESTED', { items: [{ index: 0 }] }),
        await report(order, 'REQUESTED', { items: [{ index: 1 }] }),
      ];
      await tell(order, a);
      await tell(order, b);
      const refunds = await refundsOf(order);
      expect(refunds.map(({ status, decidedById }) => [status, decidedById])).toEqual(
        Array(2).fill(['BUYER_REFUNDED', admin.user.id]),
      );
      const unitOf = (told: NormalisedRefund) =>
        refunds.find(({ externalRefundId }) => externalRefundId === told.externalRefundId)!.lines[0]!.unitId;
      expect([unitOf(a), unitOf(b)]).toEqual(units.map(({ id }) => id));
      expect(await codesOf(order)).toEqual([]);
    });
  });

  it.each([false, true])('joins one that was off and is paid after all (settled by us: %s)', async (isSettled) => {
    const order = await unsentOrder({ channel: 'SHOPEE', quantity: 2 });
    await settle(async () => expect(await statusesOf(order)).toEqual(['DELIVERED', 'DELIVERED']));
    const told = await report(order, 'REQUESTED', { items: [{ quantity: 2, amount: '30.00' }] });
    await tell(order, told);
    await intake().upsert({ ...order.received, paymentState: 'CANCELLED' });
    await tell(order, { ...told, status: 'WITHDRAWN' });
    await jobs();
    const [, own] = await refundsOf(order);
    expect(own!.lines).toHaveLength(2);
    if (isSettled) {
      ok(await approve(own!.id, '5.00'));
      ok(await credit(own!.lines[0]!.id, '1.00'));
    }
    await tell(order, { ...told, status: 'REFUNDED' });
    const refund = await refundOf(order);
    expect(refund).toMatchObject({ status: 'BUYER_REFUNDED', externalRefundId: told.externalRefundId });
    const active = refund.lines.filter((each) => each.active);
    expect(active.map(({ id }) => id)).toEqual(own!.lines.map(({ id }) => id));
    expect(active.map(({ buyerRefundMyr }) => buyerRefundMyr!.toFixed(2))).toEqual(['15.00', '15.00']);
    expect(active[0]!.creditStatus).toBe(isSettled ? 'RECORDED' : 'PENDING');
    expect(await statusesOf(order)).toEqual(['REFUNDED', 'REFUNDED']);
    expect(await codesOf(order)).toEqual(['REFUND_CONFLICT']);
  });

  it.each([2, 1])('is settled when staff confirm the unsent unit (asked for %d, paid for 1)', async (quantity) => {
    const order = await deliveredOrder({ channel: 'SHOPEE', quantity: 2 });
    const [sent, unsent] = await unitsOf(order);
    await unsend(unsent!);
    const told = await report(order, 'REQUESTED', { items: [{ quantity }] });
    const { id } = (await tell(order, told))!;
    await intake().upsert({ ...(await received(order)), paymentState: 'CANCELLED' });
    await tell(order, await report(order, 'REFUNDED', { id: told.externalRefundId }));
    expect(await codesOf(order)).toEqual(['CANCELLED_AFTER_PURCHASE', 'REFUND_NEEDS_UNIT']);
    ok(await act(`refunds/${id}/confirm-units`, { unitIds: [unsent!.id] }, operations));

    const own = (await refundsOf(order)).find(({ externalRefundId }) => externalRefundId === null);
    expect(own).toMatchObject({ status: 'REQUESTED', lines: [{ unitId: sent!.id }] });
    // Staff confirmed the units. That the code then opened another refund is not their doing.
    expect(await audits('refund.confirm_units')).toMatchObject([{ actorId: operations.user.id }]);
    expect(await audits('refund.open_for_cancellation')).toMatchObject([
      { actorId: null, after: { refundId: own!.id, unitIds: [sent!.id] } },
    ]);
    expect(await codesOf(order)).toEqual(['CANCELLED_AFTER_PURCHASE']);
    await jobs();
    ok(await approve(own!.id));
    expect(await statusesOf(order)).toEqual(['REFUNDED', 'CANCELLED']);
    expect(await orderOf(order)).toMatchObject({ status: 'CANCELLED', attentionReason: null });
  });

  it('opens none for units in a marketplace refund, and one if that is off', async () => {
    const order = await unsentOrder({ channel: 'SHOPEE' });
    await settle(async () => expect(await statusesOf(order)).toEqual(['DELIVERED']));
    const told = await report(order, 'REQUESTED');
    await tell(order, told);
    await intake().upsert({ ...order.received, paymentState: 'CANCELLED' });
    expect((await refundOf(order)).externalRefundId).toBe(told.externalRefundId);
    expect(await codesOf(order)).toEqual(['CANCELLED_AFTER_PURCHASE']);
    await tell(order, { ...told, status: 'WITHDRAWN' });
    const [, own] = await refundsOf(order);
    expect(own).toMatchObject({ status: 'REQUESTED', externalRefundId: null, lines: [{ active: true }] });
    // The order stays cancelled, so its eSIM stays hidden.
    expect(await holdsOf(order)).toEqual([true]);
    expect((await page(order)).units).toEqual([{ status: 'on_hold', qrCode: null }]);
    expect(await codesOf(order)).toEqual(['CANCELLED_AFTER_PURCHASE']);
  });

  it('and refunded at once ends as one refund, whichever comes first', async () => {
    const outcomes = await runInTurn(8, async (round) => {
      const order = await sentOrder({ channel: 'SHOPEE' });
      const told = await report(order, 'REFUNDED');
      const cancel = () => intake().upsert({ ...order.received, paymentState: 'CANCELLED' });
      const refund = () => tell(order, told);
      await Promise.all(round % 2 ? [cancel(), refund()] : [refund(), cancel()]);
      const { status, lines } = await refundOf(order);
      return [status, lines.length, await statusesOf(order), await codesOf(order)];
    });
    expect(outcomes).toEqual(Array(8).fill(['BUYER_REFUNDED', 1, ['REFUNDED'], []]));
  });

  it('leaves one unit to a marketplace refund that did not say which', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE', quantity: 3 });
    const told = await report(order, 'REQUESTED');
    await tell(order, told);
    expect(await codesOf(order)).toEqual(['REFUND_NEEDS_UNIT']);
    await intake().upsert({ ...(await received(order)), paymentState: 'CANCELLED' });
    const refunds = await refundsOf(order);
    expect(refunds.map(({ lines }) => lines.map(({ unitId }) => unitId !== null))).toEqual([
      [true],
      [true, true],
    ]);
    expect(await holdsOf(order)).toEqual([true, true, true]);
    await jobs();
    await tell(order, { ...told, status: 'REFUNDED' });
    ok(await approve(refunds[1]!.id));
    expect(await orderOf(order)).toMatchObject({ status: 'CANCELLED', attentionReason: null });
    expect((await page(order)).units).toEqual(Array(3).fill({ status: 'refunded', qrCode: null }));
  });

  it('refunded, issued and delivered at once shows no eSIM in the end', async () => {
    const outcomes = await runInTurn(6, async () => {
      const order = await sentOrder({ channel: 'SHOPEE', quantity: 3 });
      const unitIds = (await unitsOf(order)).map(({ id }) => id);
      const told = await report(order, 'REFUNDED', { items: [{ quantity: 3, amount: '51.84' }] });
      const deliver = (id: string) => worker.app.get(DeliveryService).deliver(id).catch(() => {});
      await Promise.all([
        ...unitIds.map((_, index) => answer(order, index)),
        tell(order, told),
        tell(order, told),
        intake().upsert({ ...order.received, paymentState: 'CANCELLED' }),
        ...unitIds.map(deliver),
      ]);
      await jobs();
      const { status, lines } = await refundOf(order);
      return {
        refund: [status, lines.map(({ creditStatus }) => creditStatus)],
        units: await statusesOf(order),
        codes: await codesOf(order),
      };
    });
    expect(outcomes).toEqual(
      Array(6).fill({
        refund: ['BUYER_REFUNDED', Array(3).fill('PENDING')],
        units: Array(3).fill('REFUNDED'),
        codes: [],
      }),
    );
  });

  it('covers a cancelled item only', async () => {
    const order = await deliveredOrder({ channel: 'LAZADA', quantity: 2 });
    const now = await received(order);
    const [first, second] = now.items.sort((a, b) => (a.externalLineId < b.externalLineId ? -1 : 1));
    await intake().upsert({ ...now, items: [second!], cancelledLineIds: [first!.externalLineId] });
    const { id } = await refundOf(order);
    expect(await holdsOf(order)).toEqual([true, false]);
    await jobs();
    ok(await approve(id));
    expect(await orderOf(order)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
    expect((await page(order)).units.map(({ status }) => status)).toEqual(['refunded', 'ready']);
  });
});

describe('the provider credit', () => {
  const refunded = async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE' });
    const { id } = await requested(order);
    const { id: lineId } = await line(order);
    return { order, id, lineId };
  };

  it('is null until recorded, can be corrected, and never above the cost', async () => {
    const { order, id, lineId } = await refunded();
    expect(await credit(lineId, '1.00')).toEqual(refused('NOT_REFUNDED_YET'));
    ok(await approve(id));
    expect(await line(order)).toMatchObject({ providerCreditUsd: null, creditStatus: 'PENDING' });
    expect((await detail(id)).lines[0]).toMatchObject({ providerCreditUsd: null, canRecordCredit: true });
    expect(await credit(lineId, '2.89')).toEqual(refused('CREDIT_EXCEEDS_COST'));
    expect((await credit(lineId, '-1')).status).toBe(400);
    expect(ok(await credit(lineId, '2.88')).status).toBe('APPROVED');
    expect(ok(await pay(id)).status).toBe('CLOSED');
    ok(await credit(lineId, '0'));
    expect(await line(order)).toMatchObject({
      providerCreditUsd: '0.00',
      creditStatus: 'RECORDED',
      creditRecordedById: finance.user.id,
    });
    expect((await refundOf(order)).status).toBe('CLOSED');
    expect(await audits('refund.record_credit')).toMatchObject([
      { before: { providerCreditUsd: null }, after: { providerCreditUsd: '2.88' } },
      { before: { providerCreditUsd: '2.88' }, after: { providerCreditUsd: '0.00' } },
    ]);
    expect(await credit(UNKNOWN_ID, '1')).toEqual(refused('LINE_NOT_FOUND', 404));
  });

  it('of a spare eSIM is on its purchase, and settles its code', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE' });
    const [unit] = await unitsOf(order);
    const own = unit!.purchases[0]!;
    const { id: spareId } = await db.esimPurchase.create({
      data: {
        unitId: unit!.id,
        attemptNo: 2,
        idempotencyKey: 'SPARE',
        channelOrderNo: 'WEB-SPARE',
        status: 'SURPLUS',
        costUsd: '2.88',
      },
    });
    await db.order.update({
      where: { id: order.id },
      data: { attentionReason: 'SURPLUS_ESIM', status: 'NEEDS_ATTENTION' },
    });
    const record = (id: string, amountUsd: string, by = finance) =>
      act(`purchases/${id}/credit`, { amountUsd }, by);
    const { body } = await finance.get(`/admin/orders/${order.id}`);
    expect(body.attention).toMatchObject([{ code: 'SURPLUS_ESIM', actions: ['record-credit'] }]);
    expect(await record(own.id, '1')).toEqual(refused('NOT_A_SPARE_ESIM'));
    expect(await record(spareId, '2.89')).toEqual(refused('CREDIT_EXCEEDS_COST'));
    expect((await record(spareId, '1.50', operations)).status).toBe(403);
    ok(await record(spareId, '1.50'));
    ok(await record(spareId, '1.25'));
    expect(await orderOf(order)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
    const spare = await db.esimPurchase.findUniqueOrThrow({ where: { id: spareId } });
    expect(spare.providerCreditUsd!.toFixed(2)).toBe('1.25');
    expect(await audits('refund.record_spare_credit')).toHaveLength(2);
    expect(await record(UNKNOWN_ID, '1')).toEqual(refused('PURCHASE_NOT_FOUND', 404));
  });
});

describe('ending a refunded eSIM at the provider', () => {
  const orderNos = async () => (await mocks.orders()).map(({ orderNo }) => orderNo);
  const activate = async (index = 0) =>
    mocks.changeStatus((await orderNos())[index]!, 'activated');
  const activated = (order: TestOrder) =>
    settle(async () =>
      expect((await unitsOf(order))[0]!.purchases[0]!.orderStatus).toBe('INUSE'),
    );
  /** Refunded by the marketplace, before any job runs. */
  const refunded = async (order: TestOrder) => (await tell(order, await report(order, 'REFUNDED')))!;
  const seen = async (order: TestOrder) =>
    (await operations.get(`/admin/orders/${order.id}`)).body;
  /** Any job for the refund, and what it threw. */
  const job = (refundId: string) =>
    worker.handlers.handle('refund.changed', refundId, UNKNOWN_ID).then(
      () => null,
      (error: Error) => error,
    );

  it.each(CHANNELS)('%s: is done once it was in use, and shown to staff', async (channel) => {
    const order = await deliveredOrder({ channel });
    await activate();
    await activated(order);
    await refundUnits(order, [0]);
    expect(await line(order)).toMatchObject({ terminationResult: null });
    await settle(async () =>
      expect(await line(order)).toMatchObject({ terminationResult: 'DONE', terminationDueAt: null }),
    );
    expect(await mocks.orders()).toMatchObject([{ orderStatus: 'TERMINATION' }]);
    const body = await seen(order);
    expect(body.items[0].units[0].termination).toEqual({ result: 'DONE', error: null, isOpen: false });
    expect(body.attention).toEqual([]);
    const { id } = await refundOf(order);
    expect((await detail(id)).lines[0].termination).toMatchObject({ result: 'DONE' });
    expect(await audits('refund.terminate')).toMatchObject([{ actorId: null, entityId: order.id }]);
  });

  it('is not possible before it was used, nor for every card', async () => {
    const unused = await deliveredOrder({ channel: 'SHOPEE' });
    await refunded(unused);
    await jobs();
    expect(await line(unused)).toMatchObject({ terminationResult: 'NOT_USED' });

    await mocks.reset();
    const other = await deliveredOrder({ channel: 'WEBSITE', product: OTHER_CARD });
    await activate();
    await activated(other);
    await refundUnits(other, [0]);
    await jobs();
    expect(await line(other)).toMatchObject({ terminationResult: 'NOT_SUPPORTED' });
  });

  it('keeps what the provider answers', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE' });
    await activate();
    await activated(order);
    await mocks.scenario('terminate', 'fail:5003');
    await refunded(order);
    await jobs();
    expect(await line(order)).toMatchObject({ terminationResult: 'NOT_ALLOWED' });
  });

  it('asks nothing about an eSIM that never came', async () => {
    const order = await sentOrder({ channel: 'SHOPEE' });
    const { id } = await refunded(order);
    expect(await job(id)).toBeNull();
    expect(await line(order)).toMatchObject({ terminationResult: null, terminationDueAt: null });
  });

  it('is tried again for 24 hours, and brought back by the sweep', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE' });
    await activate();
    await activated(order);
    const { id } = await refunded(order);
    await db.outboxEvent.deleteMany();
    await mocks.scenario('terminate', 'fail:2000', 2);
    expect(await job(id)).toMatchObject({ delayMs: expect.any(Number) });
    expect(await line(order)).toMatchObject({
      terminationResult: null,
      terminationError: expect.stringContaining('2000'),
      terminationDueAt: expect.any(Date),
    });
    expect((await seen(order)).items[0].units[0].termination).toMatchObject({ isOpen: true });
    expect((await worker.app.get(Sweeper).runOnce()).refunds).toBe(1);

    shift = 25 * HOUR;
    expect((await job(id))!.message).toContain('given up');
    expect(await line(order)).toMatchObject({ terminationResult: 'FAILED', terminationDueAt: null });
    await db.outboxEvent.deleteMany();
    expect((await worker.app.get(Sweeper).runOnce()).refunds).toBe(0);
  });

  it('is given up only for the eSIM that was due for 24 hours', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE', quantity: 2 });
    await activate(0);
    await activate(1);
    await jobs();
    const { id } = (await tell(
      order,
      await report(order, 'REFUNDED', { items: [{ quantity: 2, amount: '34.56' }] }),
    ))!;
    const [first, second] = (await refundOf(order)).lines;
    const dueAt = new Date(Date.now() + 25 * HOUR);
    await db.refundLine.update({ where: { id: second!.id }, data: { terminationDueAt: dueAt } });
    shift = 25 * HOUR + MINUTE;
    await db.outboxEvent.deleteMany();
    await mocks.scenario('terminate', 'fail:2000', 100);
    expect(await job(id)).toMatchObject({ delayMs: expect.any(Number) });
    const results = async () =>
      (await refundOf(order)).lines.map((each) => [each.terminationResult, each.terminationDueAt]);
    expect(await results()).toEqual([
      ['FAILED', null],
      [null, dueAt],
    ]);
    expect(await audits('refund.give_up')).toMatchObject([
      { entityId: order.id, after: { refundId: id, question: 'termination', lineIds: [first!.id] } },
    ]);
  });

  it('counts once, whichever of two jobs answers last', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE' });
    await activate();
    await activated(order);
    const { id } = await refunded(order);
    expect(await Promise.all([job(id), job(id), job(id)])).toEqual([null, null, null]);
    expect(await line(order)).toMatchObject({ terminationResult: 'DONE' });
  });

  it('alerts staff when the eSIM is used after the refund, and tries again', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE' });
    await refunded(order);
    await jobs();
    expect(await codesOf(order)).toEqual([]);
    await activate();
    await settle(async () => expect(await codesOf(order)).toEqual(['ACTIVATED_AFTER_REFUND']));
    await settle(async () => expect(await line(order)).toMatchObject({ terminationResult: 'DONE' }));
    const body = await seen(order);
    expect(body).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attention: [{ code: 'ACTIVATED_AFTER_REFUND', facts: [{}], actions: ['acknowledge'] }],
    });
    expect(body.items[0].units[0].termination).toMatchObject({ result: 'DONE' });
    expect((await page(order)).units).toEqual([{ status: 'refunded', qrCode: null }]);
    const factIds = body.attention[0].facts.map(({ id }: { id: string }) => id);
    ok(
      await act(`orders/${order.id}/acknowledge`, {
        codes: [{ code: 'ACTIVATED_AFTER_REFUND', factIds }],
      }),
    );
    expect(await orderOf(order)).toMatchObject({ status: 'REFUNDED', attentionReason: null });
  });

  /** One event about the first eSIM of each order. */
  const event = async (orders: TestOrder[], value: string, at = new Date()) =>
    (await Promise.all(orders.map(unitsOf)))
      .map((units) => units[0]!.purchases[0]!)
      .map(({ providerOrderNo, iccid }) => ({ orderNos: [providerOrderNo!], iccid: iccid!, value, at }));
  const used = async (...change: Parameters<typeof event>) =>
    worker.app.get(EsimStatusService).applyOrderStatuses(await event(...change));

  it('does not alert about use that was known, or that is over', async () => {
    const known = await deliveredOrder({ channel: 'SHOPEE' });
    const at = new Date();
    await activate();
    await activated(known);
    await refunded(known);
    await jobs();
    // Late and repeated news of the use before the refund, and the end of the plan.
    await used([known], 'INUSE', at);
    await used([known], 'USED', new Date(Date.now() + 1000));
    await used([known], 'EXPIRED', new Date(Date.now() + 2000));
    expect(await codesOf(known)).toEqual([]);
  });

  it('alerts about use that began before the refund if no one knew', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE' });
    const at = new Date();
    await refunded(order);
    await jobs();
    expect(await line(order)).toMatchObject({ usageAtRequest: 'NOT_ACTIVATED' });
    await used([order], 'INUSE', at);
    expect(await codesOf(order)).toEqual(['ACTIVATED_AFTER_REFUND']);
  });

  it('says nothing about eSIMs that are not refunded', async () => {
    const order = await deliveredOrder({ channel: 'SHOPEE', quantity: 2 });
    await used([order], 'INUSE');
    expect(await codesOf(order)).toEqual([]);
  });

  it('takes one event about many orders with a fixed number of statements', async () => {
    const some = async (count: number) => {
      const orders = await runInTurn(count, () => deliveredOrder({ channel: 'SHOPEE' }));
      await runInTurn(count, (round) => refunded(orders[round - 1]!));
      const changes = await event(orders, 'INUSE');
      const { count: sent } = await countQueries(() =>
        worker.app.get(EsimStatusService).applyOrderStatuses(changes),
      );
      const codes = await Promise.all(orders.map(codesOf));
      expect(codes).toEqual(orders.map(() => ['ACTIVATED_AFTER_REFUND']));
      return sent;
    };
    expect(await some(4)).toBe(await some(1));
  });

  it('and the refund running together never miss the use', async () => {
    const outcomes = await runInTurn(8, async (round) => {
      await mocks.reset();
      const order = await deliveredOrder({ channel: 'SHOPEE' });
      const { orderNo } = (await mocks.orders())[0]!;
      const work = [refunded(order), mocks.changeStatus(orderNo, 'activated')];
      await Promise.all(round % 2 ? work : work.reverse());
      return settle(async () => {
        const { terminationResult } = await line(order);
        expect(terminationResult).toBe('DONE');
        return terminationResult;
      });
    });
    expect(outcomes).toEqual(Array(8).fill('DONE'));
  });
});

describe('the back office', () => {
  const ROUTES: [string, string, string[]][] = [
    ['get', 'refunds', ['ADMIN', 'OPERATIONS', 'FINANCE']],
    ['get', 'refunds/ID', ['ADMIN', 'OPERATIONS', 'FINANCE']],
    ['post', 'refunds/ID/approve', ['ADMIN']],
    ['post', 'refunds/ID/reject', ['ADMIN']],
    ['post', 'refunds/ID/check-usage', ['ADMIN', 'OPERATIONS']],
    ['post', 'refunds/ID/buyer-refunded', ['ADMIN', 'FINANCE']],
    ['post', 'refunds/ID/confirm-units', ['ADMIN', 'OPERATIONS']],
    ['post', 'refund-lines/ID/credit', ['ADMIN', 'FINANCE']],
    ['post', 'purchases/ID/credit', ['ADMIN', 'FINANCE']],
  ];
  it.each(ROUTES)('%s %s is for %j', async (method, path, roles) => {
    const url = `/admin/${path.replace('ID', UNKNOWN_ID)}`;
    const replies = await Promise.all(
      [admin, operations, finance].map(async (staff) => ({
        role: staff.user.role as string,
        status: (await staff[method as 'get' | 'post'](url)).status,
      })),
    );
    expect(replies.filter(({ status }) => status !== 403).map(({ role }) => role)).toEqual(roles);
    expect(replies.map(({ status }) => status)).not.toContain(500);
  });

  const list = async (query: object = {}, by = admin) => {
    const { status, body } = await by.get('/admin/refunds', query);
    expect(status).toBe(200);
    return body as { items: { id: string }[]; nextCursor: string | null };
  };
  const ids = async (query: object, by?: Staff) => (await list(query, by)).items.map(({ id }) => id);

  it('lists refunds with filters, and what waits for each role', async () => {
    const web = await deliveredOrder({ channel: 'WEBSITE' });
    const { id: website } = await requested(web);
    const shop = await deliveredOrder({ channel: 'SHOPEE', quantity: 2 });
    const { id: shopee } = (await tell(shop, await report(shop, 'REQUESTED')))!;
    const laz = await deliveredOrder({ channel: 'LAZADA' });
    const { id: lazada } = (await tell(laz, await report(laz, 'REFUNDED')))!;

    expect(await ids({})).toEqual([lazada, shopee, website]);
    expect(await ids({ status: 'REQUESTED' })).toEqual([shopee, website]);
    expect(await ids({ channel: 'LAZADA' })).toEqual([lazada]);
    expect(await ids({ orderNumber: shop.externalOrderId })).toEqual([shopee]);
    expect(await ids({ orderNumber: 'NONE' })).toEqual([]);
    expect(await ids({ needsMe: 'true' })).toEqual([lazada, shopee, website]);
    expect(await ids({ needsMe: 'true' }, operations)).toEqual([shopee]);
    expect(await ids({ needsMe: 'true' }, finance)).toEqual([lazada]);
    ok(await approve(website));
    expect(await ids({ needsMe: 'true' }, finance)).toEqual([lazada, website]);
    ok(await credit((await line(laz)).id, '0'));
    expect(await ids({ needsMe: 'true' }, finance)).toEqual([website]);

    const first = await list({ limit: 2 });
    const second = await list({ limit: 2, cursor: first.nextCursor! });
    expect([...first.items, ...second.items].map(({ id }) => id)).toEqual([lazada, shopee, website]);
    expect(second.nextCursor).toBeNull();
    const { count } = await countQueries(() => list());
    expect((await countQueries(() => list({ limit: 1 }))).count).toBe(count);
  });

  it('leaves out credits that can not be recorded yet', async () => {
    const order = await sentOrder({ channel: 'LAZADA' });
    const { id } = (await tell(order, await report(order, 'REFUNDED')))!;
    expect(await credit((await line(order)).id, '0')).toEqual(refused('PURCHASE_NOT_SETTLED'));
    expect(await ids({ needsMe: 'true' }, finance)).toEqual([]);
    await answer(order);
    expect(await ids({ needsMe: 'true' }, finance)).toEqual([id]);
  });

  it('says what is possible now, and why the rest is not', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE' });
    const { id } = await requested(order);
    const actions = async (by?: Staff) =>
      Object.fromEntries(
        (await detail(id, by)).actions.map(
          (each: { action: string; isAllowed: boolean; refusal: { code: string } | null }) => [
            each.action,
            each.isAllowed || each.refusal!.code,
          ],
        ),
      );
    expect(await actions()).toEqual({
      approve: true,
      reject: true,
      'check-usage': true,
      'buyer-refunded': 'REFUND_NOT_APPROVED',
      'confirm-units': 'NO_UNIT_TO_CONFIRM',
    });
    expect(await actions(finance)).toMatchObject({ approve: 'FORBIDDEN', reject: 'FORBIDDEN' });
    shift = 16 * MINUTE;
    expect(await actions()).toMatchObject({ approve: 'USAGE_CHECK_NEEDED' });
  });

  it('shows costs only to those who may see them, and never the eSIM', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE' });
    const { id } = await requested(order);
    ok(await approve(id));
    ok(await credit((await line(order)).id, '1.11'));
    const { iccid, qrCode } = (await mocks.orders())[0]!;
    const seen = {
      operations: JSON.stringify([await detail(id, operations), await list({}, operations)]),
      finance: JSON.stringify(await detail(id, finance)),
    };
    expect(seen.finance).toContain('"costUsd":"2.88"');
    expect(seen.finance).toContain('"providerCreditUsd":"1.11"');
    expect(seen.operations).not.toMatch(/costUsd|1\.11|2\.88/);
    const everything = JSON.stringify([
      seen,
      (await admin.get(`/admin/orders/${order.id}`)).body,
      await audits(),
      logs.flatMap((spy) => spy.mock.calls),
    ]);
    expect(everything).not.toContain(iccid);
    expect(everything).not.toContain(qrCode);
    expect(JSON.stringify([await audits(), logs.flatMap((spy) => spy.mock.calls)])).not.toContain(BUYER);
  });

  it('shows on the order which units are refunded', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE', quantity: 2 });
    const { id } = await requested(order, [0]);
    const seen = async () => (await operations.get(`/admin/orders/${order.id}`)).body;
    const body = await seen();
    expect(body).toMatchObject({ hasRefund: true, refunds: [{ id, status: 'REQUESTED' }] });
    expect(body.items[0].units).toMatchObject([
      { refundId: id, isOnHold: true },
      { refundId: null, isOnHold: false },
    ]);
    ok(await act(`refunds/${id}/reject`, { reason: 'No' }));
    expect(await seen()).toMatchObject({ hasRefund: false, refunds: [{ id, status: 'REJECTED' }] });
  });

  it('takes as many statements for 12 units as for 1', async () => {
    const counts = async (quantity: number) => {
      const order = await deliveredOrder({ channel: 'WEBSITE', quantity });
      const unitIds = (await unitsOf(order)).map(({ id }) => id);
      const asked = await countQueries(() => ask(order, unitIds));
      await jobs();
      const { id } = ok(asked.result);
      const seen = await countQueries(() => admin.get(`/admin/refunds/${id}`));
      const lines = unitIds.map((unitId) => ({ unitId, buyerRefundMyr: PRICE }));
      const approved = await countQueries(() => act(`refunds/${id}/approve`, { lines }));
      ok(approved.result);
      return [asked.count, seen.count, approved.count];
    };
    expect(await counts(12)).toEqual(await counts(1));
  });

  it('is told that the provider could not be reached', async () => {
    const order = await deliveredOrder({ channel: 'WEBSITE' });
    const { id } = await requested(order);
    vi.spyOn(testApp.app.get(ProviderClient), 'findOrder').mockRejectedValue(new Error('a bug'));
    expect((await act(`refunds/${id}/check-usage`)).status).toBe(500);
    // A bug is no answer of the provider, and changes nothing.
    expect(await line(order)).toMatchObject({ usageAtRequest: 'NOT_ACTIVATED' });
  });
});
