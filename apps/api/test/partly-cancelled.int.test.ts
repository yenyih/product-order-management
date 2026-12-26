import { setTimeout as sleep } from 'node:timers/promises';
import { money } from '@esim/domain';
import { Logger } from '@nestjs/common';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalisedRefund } from '../src/channels/channel-adapter.js';
import { Clock } from '../src/clock.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { IssueService } from '../src/fulfilment/issue.service.js';
import { OrderPageLinks } from '../src/fulfilment/page-links.js';
import { PurchaseService } from '../src/fulfilment/purchase.service.js';
import { type NormalisedOrder, OrderIntakeService } from '../src/orders/order-intake.service.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { RefundService } from '../src/refunds/refund.service.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { freeHostPort } from './helpers/host-port.js';
import { startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { catalogueJson } from './helpers/prices.js';
import { seedDatabase } from './helpers/seed.js';
import { signIn, type Staff } from './helpers/staff.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

// The seller cancels some units of a Shopee line in Shopee's Seller Centre, and the others go on.

/** USD 2.88. */
const SKU = 'SHP-A-0047-ES-AU-K7-MQ-D-4D/60D-1GB';
const PRICE = '17.28';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let testApp: TestApp;
let db: PrismaService;
let mocks: TestProviderMock;
let worker: TestWorker;
let admin: Staff;
let operations: Staff;
let finance: Staff;
/** What the clocks show, as a distance from the real time. */
let shift: number;

beforeAll(async () => {
  const port = await freeHostPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const pushUrl = `${baseUrl}/webhooks/shopee`;
  mocks = await startTestProvider({
    webhookUrl: `${baseUrl}/webhooks/provider`,
    webhookDelayMs: 1,
    shopee: { pushUrl },
  });
  testApp = await startTestApp({ SHOPEE_PUSH_URL: pushUrl });
  await testApp.app.listen(port, '127.0.0.1');
  db = testApp.db;
  await seedDatabase(catalogueJson);
  admin = await signIn(testApp.app, db, 'ADMIN');
  operations = await signIn(testApp.app, db, 'OPERATIONS');
  finance = await signIn(testApp.app, db, 'FINANCE');
  worker = await startTestWorker();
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
  (['log', 'warn', 'error'] as const).forEach((level) =>
    vi.spyOn(Logger.prototype, level).mockImplementation(() => {}),
  );
});

afterEach(() => vi.restoreAllMocks());

// ------------------------------------------------------------------ Orders

interface Placed {
  id: string;
  externalOrderId: string;
}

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

let last = 0;
/** What we are told about an order of `ordered` units of which `cancelled` are cancelled. */
const version = (
  externalOrderId: string,
  ordered: number,
  cancelled = 0,
  change: Partial<NormalisedOrder> & { sku?: string } = {},
): NormalisedOrder => {
  const { sku = SKU, ...data } = change;
  return {
    channel: 'SHOPEE',
    externalOrderId,
    paymentState: 'PAID',
    buyerName: 'Aina',
    buyerEmail: 'aina@example.com',
    orderedAt: new Date('2026-12-01T00:00:00Z'),
    paidAt: new Date('2026-12-01T00:01:00Z'),
    items: [
      {
        externalLineId: 'L1',
        sku,
        title: 'China',
        unitPriceMyr: money(PRICE),
        quantity: ordered - cancelled,
        cancelledQuantity: cancelled,
      },
    ],
    ...data,
  };
};
const intake = () => worker.app.get(OrderIntakeService);

/** Taken in and paid. Its purchases aren't sent before `jobs()`. */
async function take(ordered: number, change: Parameters<typeof version>[3] = {}): Promise<Placed> {
  const externalOrderId = `PART${++last}`;
  const { orderId } = await intake().upsert(version(externalOrderId, ordered, 0, change));
  return { id: orderId, externalOrderId };
}
const tell = (
  { externalOrderId }: Placed,
  ordered: number,
  cancelled: number,
  change: Parameters<typeof version>[3] = {},
) => intake().upsert(version(externalOrderId, ordered, cancelled, change));

async function delivered(ordered: number): Promise<Placed> {
  const order = await take(ordered);
  await settle(async () =>
    expect(await statusesOf(order)).toEqual(Array(ordered).fill('DELIVERED')),
  );
  return order;
}

const unitsOf = ({ id }: { id: string }) =>
  db.esimUnit.findMany({
    where: { orderItem: { orderId: id } },
    include: { purchases: { orderBy: { attemptNo: 'asc' } } },
    orderBy: { unitIndex: 'asc' },
  });
const statusesOf = async (order: Placed) => (await unitsOf(order)).map(({ status }) => status);
const holdsOf = async (order: Placed) => (await unitsOf(order)).map((unit) => unit.deliveryHold);
const orderOf = ({ id }: { id: string }) => db.order.findUniqueOrThrow({ where: { id } });
const codesOf = async (order: Placed) =>
  ((await orderOf(order)).attentionReason ?? '').split(',').filter(Boolean).sort();
const refundsOf = ({ id }: { id: string }) =>
  db.refund.findMany({
    where: { orderId: id },
    include: { lines: { where: { active: true }, orderBy: { id: 'asc' } } },
    orderBy: { id: 'asc' },
  });
const refundOf = async (order: Placed) => {
  const refunds = await refundsOf(order);
  expect(refunds).toHaveLength(1);
  return refunds[0]!;
};
/** Everything that a repeat could change. */
const everything = async () => [
  await db.order.findMany(),
  await db.orderItem.findMany({ orderBy: { id: 'asc' } }),
  await db.esimUnit.findMany({ orderBy: { id: 'asc' } }),
  await db.esimPurchase.findMany({ orderBy: { id: 'asc' } }),
  await db.refund.findMany({ orderBy: { id: 'asc' } }),
  await db.refundLine.findMany({ orderBy: { id: 'asc' } }),
  await db.attentionFact.findMany({ orderBy: { id: 'asc' } }),
  await db.auditLog.findMany({ orderBy: { id: 'asc' } }),
  await db.outboxEvent.count({ where: { type: { notIn: ['order.fetch', 'inbound.received'] } } }),
];
const setUnit = async (
  order: Placed,
  index: number,
  status: 'PENDING' | 'PURCHASING' | 'FAILED',
) => {
  const unit = (await unitsOf(order))[index]!;
  const purchase = { PENDING: 'CREATED', PURCHASING: 'SUBMITTED', FAILED: 'FAILED' } as const;
  await db.esimUnit.update({ where: { id: unit.id }, data: { status, deliveredAt: null } });
  await db.esimPurchase.update({
    where: { id: unit.purchases[0]!.id },
    data: { status: purchase[status], iccid: null, qrCode: null, providerOrderNo: null },
  });
};
const detail = async ({ id }: Placed, by = admin) => (await by.get(`/admin/orders/${id}`)).body;
const refundDetail = async (id: string) => (await admin.get(`/admin/refunds/${id}`)).body;
const act = (path: string, body: object, by = admin) => by.post(`/admin/${path}`, body);
/** The buyer's page. */
async function page({ id }: Placed) {
  const token = (await testApp.app.get(OrderPageLinks).create(id)).split('/').at(-1)!;
  const { body } = await request(testApp.app.getHttpServer()).get(`/v1/order-page/${token}`);
  return (body as { items: { units: { status: string; qrCode: string | null }[] }[] }).items.flatMap(
    ({ units }) => units,
  );
}
const refundReport = (
  { externalOrderId }: Placed,
  status: NormalisedRefund['status'],
  quantity: number,
  externalRefundId = `R${++last}`,
): NormalisedRefund => ({
  externalRefundId,
  externalOrderId,
  status,
  lines: [{ externalLineId: 'L1', quantity, amountMyr: money(PRICE).times(quantity) }],
});
const tellRefund = (report: NormalisedRefund) =>
  worker.app.get(RefundService).applyMarketplace('SHOPEE', report);

/** One after another, as each round needs the database for itself. */
const runInTurn = async <T>(rounds: number, work: (round: number) => Promise<T>): Promise<T[]> =>
  rounds === 0 ? [] : [...(await runInTurn(rounds - 1, work)), await work(rounds)];

// ------------------------------------------------------------------ What ends by itself

describe('units that nothing was bought for', () => {
  it('end first, also after their purchase failed, and nothing is left to do', async () => {
    await mocks.scenario('create', 'fail:4013');
    const externalOrderId = await mocks.marketplace('shopee', 'create', {
      items: [{ sku: SKU, quantity: 2, price: PRICE }],
      buyerEmail: 'aina@example.com',
    });
    const order = await settle(async () => {
      const { id } = await db.order.findFirstOrThrow();
      const found = { id, externalOrderId };
      expect((await statusesOf(found)).sort()).toEqual(['DELIVERED', 'FAILED']);
      return found;
    });
    const [failed] = (await unitsOf(order)).filter(({ status }) => status === 'FAILED');
    expect(await codesOf(order)).toEqual(['PURCHASE_FAILED']);
    expect((await detail(order)).actions).toContain('retry-purchase');

    // Pushes of one second about one order count as the same.
    let updatedAt = Math.floor(Date.now() / 1000);
    const cancel = () =>
      mocks.marketplace('shopee', 'change', {
        id: externalOrderId,
        itemExtra: { cancelled_qty: 1 },
        updatedAt: ++updatedAt,
      });
    await cancel();
    await settle(async () => expect(await codesOf(order)).toEqual([]));
    expect((await statusesOf(order)).sort()).toEqual(['CANCELLED', 'DELIVERED']);
    expect(await orderOf(order)).toMatchObject({ status: 'DELIVERED' });
    expect((await orderOf(order)).grossMyr.toFixed(2)).toBe(PRICE);
    expect(await db.refund.count()).toBe(0);

    const shown = await detail(order);
    expect(shown.actions).not.toContain('retry-purchase');
    expect(shown.items[0]).toMatchObject({ quantity: 2, cancelledQuantity: 1, cancelledAt: null });
    expect(shown.finance.waitsFor.map(({ code }: { code: string }) => code)).not.toContain('UNIT_OPEN');
    // 90% of one unit, and the cost of one.
    expect(shown.finance).toMatchObject({ earnedMyr: '15.55', costMyr: '11.52' });
    expect(await act(`units/${failed!.id}/retry-purchase`, {})).toMatchObject({
      status: 409,
      body: { code: 'UNIT_NOT_FAILED' },
    });
    // It has completed the order.
    expect(await db.outboxEvent.count({ where: { type: 'order.fulfilled' } })).toBe(1);

    await jobs();
    const before = await everything();
    await cancel();
    await jobs();
    expect(await everything()).toEqual(before);
    // Only the one that was delivered.
    expect(await mocks.orders()).toHaveLength(1);
  });

  it('are never bought if their purchase was not sent', async () => {
    const order = await take(3);
    await tell(order, 3, 2);
    expect((await statusesOf(order)).sort()).toEqual(['CANCELLED', 'CANCELLED', 'PENDING']);
    await settle(async () => expect(await statusesOf(order)).toContain('DELIVERED'));
    shift = 2 * 60 * MINUTE;
    await worker.app.get(Sweeper).runOnce();
    await jobs();
    expect(await mocks.orders()).toHaveLength(1);
    expect(await orderOf(order)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
    expect((await orderOf(order)).grossMyr.toFixed(2)).toBe(PRICE);
  });

  it('are not bought by the payment that comes after', async () => {
    const unpaid = { paymentState: 'UNPAID', paidAt: null } as const;
    const order = await take(2, unpaid);
    await tell(order, 2, 1, unpaid);
    expect((await statusesOf(order)).sort()).toEqual(['CANCELLED', 'PENDING']);
    await tell(order, 2, 1);
    await settle(async () => expect(await statusesOf(order)).toContain('DELIVERED'));
    expect(await mocks.orders()).toHaveLength(1);
  });

  it('are the failed ones before those still to be bought', async () => {
    const order = await take(2);
    await setUnit(order, 1, 'FAILED');
    await db.order.update({ where: { id: order.id }, data: { attentionReason: 'PURCHASE_FAILED' } });
    await tell(order, 2, 1);
    expect(await statusesOf(order)).toEqual(['PENDING', 'CANCELLED']);
    expect(await codesOf(order)).toEqual([]);
  });

  it('end once, whichever version comes when', async () => {
    const order = await take(3);
    await tell(order, 3, 2);
    const before = await everything();
    await tell(order, 3, 2);
    // Read before that, and applied after it.
    await tell(order, 3, 1);
    await tell(order, 3, 0);
    await tell(order, 3, 0, { paymentState: 'UNPAID', paidAt: null });
    expect(await everything()).toEqual(before);
  });

  it('end one after the other as more are cancelled', async () => {
    const order = await take(3);
    await tell(order, 3, 1);
    expect((await statusesOf(order)).filter((status) => status === 'CANCELLED')).toHaveLength(1);
    await tell(order, 3, 2);
    expect((await statusesOf(order)).filter((status) => status === 'CANCELLED')).toHaveLength(2);
    // The rest of the line, and with it the order.
    await tell(order, 3, 0, { paymentState: 'CANCELLED', paidAt: null });
    expect(await statusesOf(order)).toEqual(['CANCELLED', 'CANCELLED', 'CANCELLED']);
    expect(await orderOf(order)).toMatchObject({ status: 'CANCELLED', attentionReason: null });
    expect(await db.refund.count()).toBe(0);
  });

  it('do not hide that something else has changed', async () => {
    const order = await take(2);
    await tell(order, 2, 1, { buyerName: 'Someone else' });
    expect((await statusesOf(order)).sort()).toEqual(['CANCELLED', 'PENDING']);
    expect(await codesOf(order)).toEqual(['ORDER_CHANGED']);
  });

  it('leave a quantity that changed without a cancellation to staff', async () => {
    const order = await take(2);
    await tell(order, 1, 0);
    expect(await statusesOf(order)).toEqual(['PENDING', 'PENDING']);
    expect(await codesOf(order)).toEqual(['ORDER_CHANGED']);
  });

  it('are left out of what staff buy for an order first seen late', async () => {
    const order = await take(2, { isLate: true });
    await tell(order, 2, 1, { isLate: true });
    expect((await statusesOf(order)).sort()).toEqual(['CANCELLED', 'PENDING']);
    expect((await act(`orders/${order.id}/buy-held-units`, {})).status).toBe(200);
    await settle(async () => expect(await statusesOf(order)).toContain('DELIVERED'));
    expect(await mocks.orders()).toHaveLength(1);
    expect(await orderOf(order)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
  });

  it('do not exist for an item that staff identify later', async () => {
    const order = await take(2, { sku: 'NO-SUCH-SKU' });
    await tell(order, 2, 1, { sku: 'NO-SUCH-SKU' });
    expect(await codesOf(order)).toEqual(['UNKNOWN_SKU']);
    expect((await page(order)).map(({ status }) => status).sort()).toEqual(['cancelled', 'preparing']);
    const [item] = await db.orderItem.findMany();
    const { productId } = await db.listingVariation.findFirstOrThrow({ where: { sku: SKU } });
    const reply = await act(`orders/${order.id}/items/${item!.id}/identify`, { productId });
    expect(reply.body.purchaseIds).toHaveLength(1);
    await settle(async () => expect(await statusesOf(order)).toEqual(['DELIVERED']));
    expect(await mocks.orders()).toHaveLength(1);
    expect(await codesOf(order)).toEqual([]);
  });

  it('do not exist in an order whose part was cancelled before we first saw it', async () => {
    const externalOrderId = `PART${++last}`;
    const { orderId } = await intake().upsert(version(externalOrderId, 3, 1));
    const order = { id: orderId, externalOrderId };
    expect((await orderOf(order)).grossMyr.toFixed(2)).toBe('34.56');
    await settle(async () => expect(await statusesOf(order)).toEqual(['DELIVERED', 'DELIVERED']));
    expect((await page(order)).map(({ status }) => status)).toEqual(['ready', 'ready', 'cancelled']);
    expect(await db.outboxEvent.count({ where: { type: 'order.fulfilled' } })).toBe(1);
    expect((await detail(order)).finance).toMatchObject({ earnedMyr: '31.10' });
    const before = await everything();
    await tell(order, 3, 1);
    await tell(order, 3, 0);
    expect(await everything()).toEqual(before);
  });

  it('leave a spare eSIM to claim if the provider sold one after all', async () => {
    const two = await take(2);
    await setUnit(two, 0, 'FAILED');
    await tell(two, 2, 1);
    const { idempotencyKey } = (await unitsOf(two))[0]!.purchases[0]!;
    await worker.app.get(IssueService).applyResult({
      idempotencyKey,
      code: '0000',
      esim: { orderNo: 'LATE-1', iccid: '8900000000000000001', qrCode: 'LPA:1$x$y' },
    });
    expect((await statusesOf(two))[0]).toBe('CANCELLED');
    expect(await codesOf(two)).toEqual(['BOUGHT_FOR_ENDED_UNIT']);
    expect((await detail(two)).attention[0].actions).toEqual(['record-credit', 'acknowledge']);
  });
});

// ------------------------------------------------------------------ What was bought

describe('a unit whose purchase has no known outcome', () => {
  it('is held, looked up and never sent again, as in a full cancellation', async () => {
    const order = await take(2);
    const [first] = await unitsOf(order);
    const submit = () => worker.app.get(PurchaseService).submit(first!.purchases[0]!.id);
    await mocks.scenario('create', 'rate_limited');
    await expect(submit()).rejects.toThrow('0429');
    await setUnitDelivered(order, 1);
    await tell(order, 2, 1);

    expect(await statusesOf(order)).toEqual(['PURCHASING', 'DELIVERED']);
    expect(await holdsOf(order)).toEqual([true, false]);
    expect(await codesOf(order)).toEqual(['CANCELLED_AFTER_PURCHASE']);
    const refund = await refundOf(order);
    expect(refund).toMatchObject({
      status: 'REQUESTED',
      externalRefundId: null,
      lines: [{ unitId: first!.id }],
    });
    shift = MINUTE;
    await expect(submit()).rejects.toThrow('no such order');
    shift = 11 * MINUTE;
    await submit();
    expect((await statusesOf(order))[0]).toBe('FAILED');
    expect((await unitsOf(order))[0]!.purchases).toMatchObject([{ sendCount: 1 }]);

    // Buying again is not offered, and the code can be settled.
    const shown = await detail(order);
    expect(shown.actions).not.toContain('retry-purchase');
    expect(shown.attention.find(({ code }: { code: string }) => code === 'PURCHASE_FAILED').actions).toEqual([
      'acknowledge',
    ]);
    expect(await act(`units/${first!.id}/retry-purchase`, {})).toMatchObject({ status: 409 });
    const { facts } = shown.attention.find(({ code }: { code: string }) => code === 'PURCHASE_FAILED');
    const factIds = facts.map(({ id }: { id: string }) => id);
    expect(
      (await act(`orders/${order.id}/acknowledge`, { codes: [{ code: 'PURCHASE_FAILED', factIds }] })).status,
    ).toBe(200);
    expect((await statusesOf(order))[0]).toBe('CANCELLED');
    const lines = [{ unitId: first!.id, buyerRefundMyr: PRICE }];
    expect((await act(`refunds/${refund.id}/approve`, { lines })).status).toBe(200);
    expect(await refundOf(order)).toMatchObject({ status: 'CLOSED', lines: [{ creditStatus: 'NOT_NEEDED' }] });
    expect(await orderOf(order)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
    expect(await mocks.orders()).toEqual([]);
  });

  it('keeps an eSIM that comes from the buyer, and its credit can be recorded', async () => {
    const order = await take(2);
    await mocks.scenario('create', 'no_webhook', 2);
    await jobs();
    await setUnitDelivered(order, 1);
    await tell(order, 2, 1);
    const [first] = await unitsOf(order);
    const { idempotencyKey } = first!.purchases[0]!;
    const sold = (await mocks.orders()).find((each) => each.idempotencyKey === idempotencyKey)!;
    const { orderNo, iccid, qrCode } = sold;
    const esim = { orderNo, iccid: iccid!, qrCode: qrCode! };
    await worker.app.get(IssueService).applyResult({ idempotencyKey, code: '0000', esim });
    await jobs();
    expect(await statusesOf(order)).toEqual(['ISSUED', 'DELIVERED']);
    expect((await page(order))[0]).toEqual({ status: 'on_hold', qrCode: null });

    const { id, lines } = await refundOf(order);
    const amounts = [{ unitId: first!.id, buyerRefundMyr: PRICE }];
    expect((await act(`refunds/${id}/check-usage`, {})).status).toBe(200);
    expect((await act(`refunds/${id}/approve`, { lines: amounts })).status).toBe(200);
    expect((await act(`refund-lines/${lines[0]!.id}/credit`, { amountUsd: '1.00' }, finance)).status).toBe(200);
    expect(await refundOf(order)).toMatchObject({ status: 'CLOSED' });
    expect(await orderOf(order)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
  });
});

/** As if its eSIM had come and gone out. */
async function setUnitDelivered(order: Placed, index: number) {
  const { id, purchases } = (await unitsOf(order))[index]!;
  await db.esimPurchase.update({
    where: { id: purchases[0]!.id },
    data: {
      status: 'SUCCEEDED',
      providerOrderNo: `SET-${id}`,
      iccid: `SET-${id}`,
      qrCode: 'LPA:1$set$set',
    },
  });
  await db.esimUnit.update({ where: { id }, data: { status: 'DELIVERED', deliveredAt: new Date() } });
}

describe('when all of them were bought', () => {
  it('staff say which one it is, and settle it like any cancelled one', async () => {
    const order = await delivered(2);
    await tell(order, 2, 1);
    expect(await codesOf(order)).toEqual(['CANCELLED_AFTER_PURCHASE', 'REFUND_NEEDS_UNIT']);
    expect((await orderOf(order)).grossMyr.toFixed(2)).toBe(PRICE);
    const { id, lines } = await refundOf(order);
    expect(lines).toMatchObject([{ unitId: null }]);
    expect(lines[0]!.buyerRefundMyr!.toFixed(2)).toBe(PRICE);
    // No one knows yet which one it is, so the buyer keeps both until then.
    expect((await page(order)).map(({ status }) => status)).toEqual(['ready', 'ready']);

    const ids = (await unitsOf(order)).map((unit) => unit.id);
    const { unitsToConfirm } = await refundDetail(id);
    expect(unitsToConfirm).toMatchObject([{ count: 1, units: [{ id: ids[0] }, { id: ids[1] }] }]);
    expect((await act(`refunds/${id}/confirm-units`, { unitIds: [ids[1]] }, operations)).status).toBe(200);
    expect((await page(order))[1]).toEqual({ status: 'on_hold', qrCode: null });
    expect((await page(order))[0]!.status).toBe('ready');
    expect(await codesOf(order)).toEqual(['CANCELLED_AFTER_PURCHASE']);
    // The marketplace has cancelled it, so the buyer can't be given it back.
    expect(await act(`refunds/${id}/reject`, { reason: 'No' })).toMatchObject({
      status: 409,
      body: { code: 'ORDER_CANCELLED' },
    });

    await jobs();
    const approved = [{ unitId: ids[1], buyerRefundMyr: PRICE }];
    expect((await act(`refunds/${id}/approve`, { lines: approved })).status).toBe(200);
    expect(await statusesOf(order)).toEqual(['DELIVERED', 'REFUNDED']);
    expect((await act(`refund-lines/${lines[0]!.id}/credit`, { amountUsd: '1.00' }, finance)).status).toBe(200);
    expect(await refundOf(order)).toMatchObject({ status: 'CLOSED' });
    expect(await orderOf(order)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
    await jobs();
    // Two sold, less the fee and the one paid back; two bought, less the credit.
    expect((await detail(order)).finance).toMatchObject({
      earnedMyr: '13.82',
      costMyr: '23.04',
      providerCreditMyr: '4.00',
      buyerRefundMyr: PRICE,
    });

    const before = await everything();
    await tell(order, 2, 1);
    await tell(order, 2, 0);
    expect(await everything()).toEqual(before);
  });

  it('asks only about those left once the failed one has ended', async () => {
    const order = await delivered(3);
    await setUnit(order, 0, 'FAILED');
    await tell(order, 3, 2);
    expect(await statusesOf(order)).toEqual(['CANCELLED', 'DELIVERED', 'DELIVERED']);
    const { id, lines } = await refundOf(order);
    expect(lines).toMatchObject([{ unitId: null }]);
    const ids = (await unitsOf(order)).map((unit) => unit.id);
    const { unitsToConfirm } = await refundDetail(id);
    expect(unitsToConfirm[0].units.map((unit: { id: string }) => unit.id)).toEqual(ids.slice(1));
    // The one that has ended is counted already.
    expect(await act(`refunds/${id}/confirm-units`, { unitIds: [ids[0]] })).toMatchObject({ status: 409 });
  });

  it('adds to the refund when more are cancelled, and names the last ones itself', async () => {
    const order = await delivered(3);
    await tell(order, 3, 1);
    await tell(order, 3, 2);
    expect((await refundOf(order)).lines.map(({ unitId }) => unitId)).toEqual([null, null]);
    await tell(order, 3, 0, { paymentState: 'CANCELLED', paidAt: null });
    const { lines } = await refundOf(order);
    expect(lines.map(({ unitId }) => unitId)).not.toContain(null);
    expect(lines).toHaveLength(3);
    expect(await holdsOf(order)).toEqual([true, true, true]);
  });

  it('leaves out what had ended before the whole order was cancelled', async () => {
    const order = await delivered(2);
    await setUnit(order, 0, 'FAILED');
    await tell(order, 2, 1);
    await tell(order, 2, 0, { paymentState: 'CANCELLED', paidAt: null });
    const units = await unitsOf(order);
    expect((await refundOf(order)).lines.map(({ unitId }) => unitId)).toEqual([units[1]!.id]);
  });

  it('reads the settlement again after 14 days', async () => {
    const order = await delivered(2);
    await tell(order, 2, 1);
    const settlement = await db.orderSettlement.findUniqueOrThrow({ where: { orderId: order.id } });
    expect(settlement).toMatchObject({ isFinal: false, refundedAt: expect.any(Date) });
    expect(settlement.nextReadAt!.getTime() - Date.now()).toBeGreaterThan(13.9 * DAY);
  });
});

// ------------------------------------------------------------------ Beside a refund of the marketplace

describe('beside a refund that Shopee reports', () => {
  it('that is about another unit, both end, and staff are told to compare', async () => {
    const order = await delivered(2);
    await tell(order, 2, 1);
    await tellRefund(refundReport(order, 'REFUNDED', 1));
    const [own, theirs] = await refundsOf(order);
    expect(own).toMatchObject({ externalRefundId: null, lines: [{ unitId: null }] });
    expect(theirs).toMatchObject({ status: 'BUYER_REFUNDED', lines: [{ unitId: null }] });
    expect(await codesOf(order)).toContain('REFUND_CONFLICT');
  });

  it('that is about all units takes the cancelled one over', async () => {
    const order = await delivered(2);
    await tell(order, 2, 1);
    await tellRefund(refundReport(order, 'REFUNDED', 2));
    const refund = await refundOf(order);
    expect(refund.externalRefundId).not.toBeNull();
    expect(refund.lines).toHaveLength(2);
    expect(await statusesOf(order)).toEqual(['REFUNDED', 'REFUNDED']);
    await tell(order, 2, 1);
    expect(await refundsOf(order)).toHaveLength(1);
  });

  it('that is about the other unit is not mixed up with one that has ended', async () => {
    const order = await delivered(2);
    await setUnit(order, 0, 'FAILED');
    await tell(order, 2, 1);
    await tellRefund(refundReport(order, 'REFUNDED', 1));
    expect(await statusesOf(order)).toEqual(['CANCELLED', 'REFUNDED']);
    expect((await refundOf(order)).lines).toMatchObject([{ creditStatus: 'PENDING' }]);
  });

  it('that is off again, nothing more is bought', async () => {
    const order = await take(2);
    const requested = refundReport(order, 'REQUESTED', 2);
    await tellRefund(requested);
    expect(await holdsOf(order)).toEqual([true, true]);
    await tell(order, 2, 1);
    await tellRefund({ ...requested, status: 'REJECTED' });
    expect((await statusesOf(order)).sort()).toEqual(['CANCELLED', 'PENDING']);
    await settle(async () => expect(await statusesOf(order)).toContain('DELIVERED'));
    expect(await mocks.orders()).toHaveLength(1);
  });
});

// ------------------------------------------------------------------ At the same moment

it('and the purchase at the same moment never buy for a cancelled unit', async () => {
  const outcomes = await runInTurn(16, async (round) => {
    const order = await take(2);
    const ids = (await unitsOf(order)).map((unit) => unit.purchases[0]!.id);
    const buy = () => Promise.all(ids.map((id) => worker.app.get(PurchaseService).submit(id)));
    // A claim is quicker than a cancellation, so in half of the rounds it starts a little later.
    const buyLater = () => sleep(round).then(buy);
    await Promise.all([tell(order, 2, 1), round % 2 ? buy() : buyLater()]);
    // Also one that waited for a lock, or is tried again.
    await buy();
    const units = await unitsOf(order);
    const ended = units.filter(({ status }) => status === 'CANCELLED');
    const lines = (await refundsOf(order)).flatMap((refund) => refund.lines);
    return {
      cancelled: ended.length + lines.length,
      sentForEnded: ended.flatMap(({ purchases }) => purchases).filter(({ sendCount }) => sendCount > 0).length,
      ended: ended.length,
    };
  });
  expect(outcomes.every(({ cancelled }) => cancelled === 1)).toBe(true);
  expect(outcomes.every(({ sentForEnded }) => sentForEnded === 0)).toBe(true);
  const ended = outcomes.reduce((sum, each) => sum + each.ended, 0);
  expect(await mocks.orders()).toHaveLength(2 * outcomes.length - ended);
});

it('and a purchase that waits for its unit is not sent once that is cancelled', async () => {
  const order = await take(2);
  const ids = (await unitsOf(order)).map((unit) => unit.purchases[0]!.id);
  let buying: Promise<unknown> | undefined;
  // The worker's connections are others than the API's, whose transaction this is.
  await db.runInTransaction(async () => {
    await testApp.app.get(OrderIntakeService).upsert(version(order.externalOrderId, 2, 1));
    buying = Promise.all(ids.map((id) => worker.app.get(PurchaseService).submit(id)));
    await vi.waitFor(async () => {
      const [row] = await worker.app.get(PrismaService).$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      expect(row!.waiting).toBe(2);
    });
  });
  await buying;
  expect((await statusesOf(order)).sort()).toEqual(['CANCELLED', 'PURCHASING']);
  expect(await mocks.orders()).toHaveLength(1);
});

it('takes the same version ten times at once as one', async () => {
  const order = await delivered(3);
  await setUnit(order, 0, 'FAILED');
  await Promise.all(Array.from({ length: 10 }, () => tell(order, 3, 2)));
  expect(await statusesOf(order)).toEqual(['CANCELLED', 'DELIVERED', 'DELIVERED']);
  expect((await refundOf(order)).lines).toHaveLength(1);
});

it('takes as many statements for 50 lines as for 1', async () => {
  const [line] = version('X', 2, 1).items;
  const run = async (size: number) => {
    const items = (cancelledQuantity: number) =>
      Array.from({ length: size }, (_, index) => ({
        ...line!,
        externalLineId: String(index),
        quantity: 2 - cancelledQuantity,
        cancelledQuantity,
      }));
    const order = await take(1, { items: items(0) });
    return (await countQueries(() => tell(order, 1, 0, { items: items(1) }))).count;
  };
  expect(await run(50)).toBe(await run(1));
});
