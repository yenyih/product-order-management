import { createHmac } from 'node:crypto';
import { money } from '@esim/domain';
import { type INestApplication, Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelAdapters } from '../src/channels/channels.module.js';
import { MarketplaceFetches } from '../src/channels/marketplace-fetches.js';
import { Clock } from '../src/clock.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { FinanceHandler } from '../src/finance/finance.handler.js';
import { DeliveryService } from '../src/fulfilment/delivery.service.js';
import { IssueService } from '../src/fulfilment/issue.service.js';
import { LatePurchaseService } from '../src/fulfilment/late-purchase.service.js';
import { MailError, Mailer } from '../src/fulfilment/mailer.js';
import { PurchaseService } from '../src/fulfilment/purchase.service.js';
import type { Channel, Prisma } from '../src/generated/prisma/client.js';
import { type NormalisedOrder, OrderIntakeService } from '../src/orders/order-intake.service.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { ProviderClient } from '../src/provider/provider.client.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { createListing, createOrder, createProduct, createPurchase } from './helpers/factories.js';
import { startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { signIn, type Staff } from './helpers/staff.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

const PRODUCT_CODE = 'A-0047-ES-AU-MQ-T-K7-3D/60D-5GB';
const UNKNOWN_ID = '01890000-0000-7000-8000-000000000002';
const BUYER = 'Buyer@Example.com';
const HOUR = 3_600_000;

let testApp: TestApp;
let app: INestApplication;
let db: PrismaService;
let mocks: TestProviderMock;
let worker: TestWorker;
let delivery: DeliveryService;
let admin: Staff;
let operations: Staff;
let finance: Staff;
let productId: string;
let sku: string;
/** What the worker's clock shows, as a distance from the real time. */
let shift: number;
let logs: ReturnType<typeof vi.spyOn>[];

beforeAll(async () => {
  mocks = await startTestProvider();
  testApp = await startTestApp();
  ({ app, db } = testApp);
  await db.pricingSetting.create({ data: { markup: '1.5', usdMyrRate: '4' } });
  productId = (await createProduct(db, { productCode: PRODUCT_CODE })).id;
  sku = (await createListing(db, { productIds: [productId] })).variations[0]!.sku;
  [admin, operations, finance] = [
    await signIn(app, db, 'ADMIN'),
    await signIn(app, db, 'OPERATIONS'),
    await signIn(app, db, 'FINANCE'),
  ];
  worker = await startTestWorker({ without: [FinanceHandler] });
  worker.handlers.registerHandler('finance.stale', async () => {});
  delivery = worker.app.get(DeliveryService);
});

afterAll(async () => {
  await worker?.close();
  await testApp?.close();
  await mocks?.close();
});

beforeEach(async () => {
  await db.$executeRaw`TRUNCATE "Order", "OutboxEvent", "AuditLog", "MarketplaceFetch" CASCADE`;
  await mocks.reset();
  shift = 0;
  vi.spyOn(worker.app.get(Clock), 'now').mockImplementation(async () => new Date(Date.now() + shift));
  logs = (['log', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(Logger.prototype, level).mockImplementation(() => {}),
  );
});

afterEach(() => vi.restoreAllMocks());

let lastOrder = 0;
const order = (data: Partial<NormalisedOrder> = {}): NormalisedOrder => ({
  channel: 'SHOPEE',
  externalOrderId: `ADMIN${++lastOrder}`,
  paymentState: 'PAID',
  buyerName: null,
  buyerEmail: BUYER,
  orderedAt: new Date(),
  paidAt: new Date(),
  items: [line('1', sku)],
  ...data,
});
const line = (externalLineId: string, itemSku: string, quantity = 1, price = '17.28') => ({
  externalLineId,
  sku: itemSku,
  title: '',
  unitPriceMyr: money(price),
  quantity,
});
const takeIn = async (received: NormalisedOrder) =>
  (await app.get(OrderIntakeService).upsert(received)).orderId;

const orderOf = (id: string) => db.order.findUniqueOrThrow({ where: { id } });
const unitsOf = (orderId: string) =>
  db.esimUnit.findMany({
    where: { orderItem: { orderId } },
    include: { purchases: true, deliveries: true },
    orderBy: [{ orderItem: { externalLineId: 'asc' } }, { unitIndex: 'asc' }],
  });
const events = async (type: string) =>
  (await db.outboxEvent.findMany({ where: { type } })).map(({ entityId }) => entityId).sort();
const audits = () => db.auditLog.findMany({ orderBy: { id: 'asc' } });
const forget = () => db.outboxEvent.deleteMany();
const detail = async (id: string, by = admin) => {
  const { status, body } = await by.get(`/admin/orders/${id}`);
  expect(status).toBe(200);
  return body;
};
const attention = async (id: string) =>
  Object.fromEntries(
    (await detail(id)).attention.map((a: { code: string; actions: string[] }) => [a.code, a.actions]),
  );
/** The facts that someone who opens the order now is shown for each code. */
const openFacts = async (id: string): Promise<Record<string, string[]>> =>
  Object.fromEntries(
    (await detail(id)).attention.map((a: { code: string; facts: { id: string }[] }) => [
      a.code,
      a.facts.map((fact) => fact.id),
    ]),
  );
const act = (path: string, body: object = {}, by = operations) => by.post(`/admin/${path}`, body);
/** As someone does who has just opened the order. */
const acknowledge = async (id: string, ...codes: string[]) => {
  const facts = await openFacts(id);
  return act(`orders/${id}/acknowledge`, {
    codes: codes.map((code) => ({ code, factIds: facts[code] ?? [] })),
  });
};
const refused = (code: string, status = 409) =>
  expect.objectContaining({ status, body: expect.objectContaining({ code, message: expect.any(String) }) });

/** An order whose eSIMs are ready to be delivered. */
async function issued({
  quantity = 1,
  channel = 'SHOPEE',
  ...data
}: { quantity?: number; channel?: Channel } & Partial<Prisma.OrderUncheckedCreateInput> = {}) {
  const created = await createOrder(db, {
    quantity,
    channel,
    productId,
    buyerEmail: BUYER,
    paidAt: new Date(),
    ...data,
  });
  await Promise.all(
    created.units.map(({ id }) =>
      createPurchase(db, id, {
        status: 'SUCCEEDED',
        iccid: `ICCID-${id}`,
        qrCode: `LPA:1$rsp.example$${id}`,
        providerOrderNo: `PV-${id}`,
      }),
    ),
  );
  await db.esimUnit.updateMany({
    where: { orderItem: { orderId: created.id } },
    data: { status: 'ISSUED' },
  });
  return created;
}

const undeliverable = (data: Parameters<typeof issued>[0] = {}) =>
  issued({ status: 'NEEDS_ATTENTION', attentionReason: 'DELIVERY_FAILED', ...data });

describe('every admin route', () => {
  const ROUTES: [string, string, string[]][] = [
    ['get', 'orders', ['ADMIN', 'OPERATIONS', 'FINANCE']],
    ['get', 'orders/ID', ['ADMIN', 'OPERATIONS', 'FINANCE']],
    ['post', 'units/ID/retry-purchase', ['ADMIN', 'OPERATIONS']],
    ['post', 'orders/ID/buy-held-units', ['ADMIN', 'OPERATIONS']],
    ['post', 'orders/ID/close-held-units', ['ADMIN', 'OPERATIONS']],
    ['post', 'orders/ID/items/ID/identify', ['ADMIN', 'OPERATIONS']],
    ['post', 'orders/ID/resend-delivery', ['ADMIN', 'OPERATIONS']],
    ['post', 'orders/resend-deliveries', ['ADMIN', 'OPERATIONS']],
    ['post', 'orders/ID/mark-sent', ['ADMIN', 'OPERATIONS']],
    ['post', 'orders/ID/page-link', ['ADMIN', 'OPERATIONS']],
    ['post', 'orders/ID/new-page-link', ['ADMIN', 'OPERATIONS']],
    ['post', 'orders/ID/buyer-email', ['ADMIN', 'OPERATIONS']],
    ['post', 'orders/ID/acknowledge', ['ADMIN', 'OPERATIONS']],
    ['post', 'orders/ID/retry-confirmation', ['ADMIN', 'OPERATIONS']],
    ['get', 'marketplace-fetches', ['ADMIN', 'OPERATIONS', 'FINANCE']],
    ['post', 'marketplace-fetches/ID/retry', ['ADMIN', 'OPERATIONS']],
  ];

  it.each(ROUTES)('%s %s is for %j', async (method, path, roles) => {
    const url = `/admin/${path.replaceAll('ID', UNKNOWN_ID)}`;
    const replies = await Promise.all(
      [admin, operations, finance].map(async (staff) => [
        staff.user.role,
        (await staff[method as 'get' | 'post'](url)).status,
      ]),
    );
    const allowed = replies.filter(([, status]) => status !== 403).map(([role]) => role);
    expect(allowed).toEqual(roles);
    expect(replies.map(([, status]) => status)).not.toContain(500);
  });
});

describe('the order list', () => {
  const list = async (query: object = {}, by = finance) => {
    const { status, body } = await by.get('/admin/orders', query);
    expect(status).toBe(200);
    return body as { items: { id: string }[]; nextCursor: string | null };
  };
  const ids = async (query: object) => (await list(query)).items.map(({ id }) => id);

  it('shows the newest first, in pages that lose nothing', async () => {
    const at = new Date('2026-05-01T00:00:00Z');
    const created = await Promise.all(
      Array.from({ length: 5 }, (_, n) =>
        // Three at the same time: the id decides.
        createOrder(db, { productId, orderedAt: new Date(at.getTime() + Math.max(n - 2, 0)) }),
      ),
    );
    const expected = [...created]
      .sort((a, b) => b.orderedAt.getTime() - a.orderedAt.getTime() || (a.id < b.id ? 1 : -1))
      .map(({ id }) => id);
    const walk = async (cursor?: string): Promise<string[]> => {
      const { items, nextCursor } = await list({ limit: 2, ...(cursor && { cursor }) });
      expect(items.length).toBeLessThanOrEqual(2);
      return [...items.map(({ id }) => id), ...(nextCursor ? await walk(nextCursor) : [])];
    };
    expect(await walk()).toEqual(expected);
    expect((await finance.get('/admin/orders', { limit: 101 })).status).toBe(400);
  });

  it('filters', async () => {
    const day = (n: number) => new Date(Date.UTC(2026, 0, n));
    const shopee = await createOrder(db, { productId, orderedAt: day(1), buyerEmail: BUYER });
    const lazada = await createOrder(db, {
      productId,
      channel: 'LAZADA',
      orderedAt: day(2),
      status: 'NEEDS_ATTENTION',
      attentionReason: 'ORDER_CHANGED,NO_BUYER_EMAIL',
      externalOrderId: shopee.externalOrderId,
    });
    expect(await ids({ channel: 'LAZADA' })).toEqual([lazada.id]);
    expect(await ids({ status: 'PROCESSING' })).toEqual([shopee.id]);
    expect(await ids({ attention: 'NO_BUYER_EMAIL' })).toEqual([lazada.id]);
    expect(await ids({ attention: 'NO_BUYER_EMAIL', status: 'PROCESSING' })).toEqual([]);
    expect(await ids({ attention: 'UNKNOWN_SKU' })).toEqual([]);
    expect(await ids({ from: day(2).toISOString() })).toEqual([lazada.id]);
    expect(await ids({ to: day(2).toISOString() })).toEqual([shopee.id]);
    expect(await ids({ orderNumber: shopee.externalOrderId })).toEqual([lazada.id, shopee.id]);
    expect(await ids({ orderNumber: shopee.externalOrderId.slice(0, -1) })).toEqual([]);
    expect(await ids({ buyerEmail: BUYER.toUpperCase() })).toEqual([shopee.id]);
    expect(await ids({ buyerEmail: 'uyer@example.com' })).toEqual([]);
    expect((await finance.get('/admin/orders', { attention: 'NONSENSE' })).status).toBe(400);
  });

  it('shows no address and no costs, and takes one statement for any number', async () => {
    await issued();
    const one = await countQueries(() => list());
    await Promise.all(Array.from({ length: 10 }, () => createOrder(db, { productId })));
    const many = await countQueries(() => list());
    expect(many.count).toBe(one.count);
    expect(JSON.stringify(many.result)).not.toMatch(/@|cost|rate|email/i);
  });
});

describe('the order detail', () => {
  it('shows everything but the eSIM, and costs only to who may see profit', async () => {
    const { id, units } = await undeliverable();
    await db.deliveryAttempt.create({
      data: { unitId: units[0]!.id, medium: 'EMAIL', status: 'FAILED', error: 'MAIL_HTTP_400' },
    });
    const seen = await detail(id, operations);
    expect(seen).toMatchObject({
      id,
      channel: 'SHOPEE',
      status: 'NEEDS_ATTENTION',
      buyerEmail: BUYER,
      grossMyr: '17.28',
      attention: [
        {
          code: 'DELIVERY_FAILED',
          explanation: expect.stringMatching(/\w+ \w+/),
          actions: ['resend-delivery', 'buyer-email', 'page-link', 'mark-sent'],
        },
      ],
      items: [
        {
          sku: 'TEST-SKU',
          unitPriceMyr: '17.28',
          units: [
            {
              id: units[0]!.id,
              status: 'ISSUED',
              purchases: [{ attemptNo: 1, status: 'SUCCEEDED' }],
              deliveries: [{ medium: 'EMAIL', status: 'FAILED', error: 'MAIL_HTTP_400' }],
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(seen)).not.toMatch(/LPA:|ICCID-|qrCode|iccid|costUsd|usdMyrRate/);

    const costs = await detail(id, finance);
    expect(costs.items[0].units[0].purchases[0].costUsd).toBe('2.88');
    expect(costs.usdMyrRate).toBe('4');
    // Finance may look only.
    expect(costs.attention[0].actions).toEqual([]);
    expect(costs.actions).toEqual([]);
    expect(await finance.get(`/admin/orders/${UNKNOWN_ID}`)).toEqual(refused('ORDER_NOT_FOUND', 404));
  });

  it('takes as many statements for 20 units as for 1', async () => {
    const [one, many] = [await issued(), await issued({ quantity: 20 })];
    const few = await countQueries(() => detail(one.id));
    expect((await countQueries(() => detail(many.id))).count).toBe(few.count);
  });
});

describe('retrying a failed purchase', () => {
  const failed = async (data?: Partial<NormalisedOrder>) => {
    const id = await takeIn(order(data));
    const [unit] = await unitsOf(id);
    await mocks.scenario('create', 'fail:4010');
    await worker.app.get(PurchaseService).submit(unit!.purchases[0]!.id);
    await forget();
    return { id, unitId: unit!.id };
  };

  it('buys once, and says who asked for it', async () => {
    const { id, unitId } = await failed();
    expect(await attention(id)).toEqual({ PURCHASE_FAILED: ['retry-purchase'] });
    expect((await detail(id)).items[0].units[0].actions).toEqual(['retry-purchase']);
    const replies = await Promise.all([1, 2].map(async () => act(`units/${unitId}/retry-purchase`)));
    const [done, again] = replies.sort((a, b) => a.status - b.status);
    expect(done).toMatchObject({ status: 200, body: { purchaseId: expect.any(String) } });
    expect(again).toEqual(refused('UNIT_NOT_FAILED'));
    expect(await events('purchase.requested')).toEqual([done!.body.purchaseId]);
    expect(await audits()).toMatchObject([
      {
        actorId: operations.user.id,
        action: 'order.retry_purchase',
        entity: 'Order',
        entityId: id,
        after: { unitId, purchaseId: done!.body.purchaseId, attemptNo: 2 },
      },
    ]);
  });

  it('says who asked when the provider had sold it after all', async () => {
    const { id, unitId } = await failed();
    const [unit] = await unitsOf(id);
    const { id: purchaseId, channelOrderNo } = unit!.purchases[0]!;
    vi.spyOn(app.get(ProviderClient), 'findOrder').mockResolvedValue({
      orderNo: 'PV-LATE',
      channelOrderNo,
      orderStatus: 'NOTACTIVE',
    });
    expect(await act(`units/${unitId}/retry-purchase`)).toEqual(refused('ALREADY_BOUGHT'));
    expect((await unitsOf(id))[0]).toMatchObject({ purchases: [{ status: 'SUBMITTED' }] });
    expect(await audits()).toMatchObject([
      {
        actorId: operations.user.id,
        action: 'order.retry_found_sale',
        entity: 'Order',
        entityId: id,
        after: { unitId, purchaseIds: [purchaseId] },
      },
    ]);
  });

  it('explains why it is refused', async () => {
    const { id, unitId } = await failed();
    expect(await act(`units/${UNKNOWN_ID}/retry-purchase`)).toEqual(refused('UNIT_NOT_FOUND', 404));
    const lookup = vi.spyOn(app.get(ProviderClient), 'findOrder');
    await mocks.scenario('orders', 'fail:2000', 5);
    expect(await act(`units/${unitId}/retry-purchase`)).toEqual(refused('TRY_AGAIN_LATER'));
    expect(lookup).toHaveBeenCalled();
    await mocks.clearScenarios();
    await db.esimUnit.update({ where: { id: unitId }, data: { deliveryHold: true } });
    expect(await act(`units/${unitId}/retry-purchase`)).toEqual(refused('UNIT_ON_HOLD'));
    expect((await detail(id)).items[0].units[0].actions).toEqual([]);
    await db.esimUnit.update({ where: { id: unitId }, data: { deliveryHold: false } });
    await db.esimPurchase.updateMany({ data: { boughtLateAt: new Date() } });
    expect(await act(`units/${unitId}/retry-purchase`)).toEqual(refused('ALREADY_BOUGHT'));
    await db.esimPurchase.updateMany({
      data: { boughtLateAt: null, attemptNo: 9, channelOrderNo: `${'9'.repeat(97)}-A9` },
    });
    expect(await act(`units/${unitId}/retry-purchase`)).toEqual(refused('ORDER_NUMBER_TOO_LONG'));
    expect(await audits()).toEqual([]);
  });
});

/** Opens a refund that covers this unit, or if none is given, any unit of the item. */
const openRefund = async (orderId: string, orderItemId: string, unitId: string | null = null) => {
  const { id: refundId } = await db.refund.create({
    data: { orderId, channel: 'SHOPEE', reason: 'test' },
  });
  await db.refundLine.create({
    data: { refundId, orderId, orderItemId, unitId, creditStatus: 'PENDING' },
  });
};

describe('buying held units', () => {
  const late = (data: Partial<NormalisedOrder> = {}) =>
    takeIn(order({ isLate: true, items: [line('1', sku, 2)], ...data }));

  it('buys them once, and releases the hold', async () => {
    const id = await late();
    expect(await attention(id)).toEqual({ FIRST_SEEN_LATE: ['buy-held-units', 'close-held-units'] });
    await forget();
    const replies = await Promise.all([1, 2].map(async () => act(`orders/${id}/buy-held-units`)));
    const [done, again] = replies.sort((a, b) => a.status - b.status);
    expect(done!.status).toBe(200);
    expect(again).toEqual(refused('NOTHING_TO_BUY'));

    const units = await unitsOf(id);
    const { externalOrderId, status, attentionReason } = await orderOf(id);
    expect(units.map((unit) => [unit.deliveryHold, unit.purchases.length])).toEqual([
      [false, 1],
      [false, 1],
    ]);
    // The numbers that intake would have given them.
    expect(units.map((unit) => unit.purchases[0]!.channelOrderNo)).toEqual([
      `SHP-${externalOrderId}-1-A1`,
      `SHP-${externalOrderId}-2-A1`,
    ]);
    expect(await events('purchase.requested')).toEqual([...done!.body.purchaseIds].sort());
    expect([status, attentionReason]).toEqual(['PROCESSING', null]);
    expect(await audits()).toMatchObject([
      { action: 'order.buy_held_units', entityId: id, actorId: operations.user.id },
    ]);
  });

  it('works for paid contents that differed, which can be acknowledged only then', async () => {
    const unpaid = order({ paymentState: 'UNPAID', paidAt: null });
    const id = await takeIn(unpaid);
    // Money has moved, so the stored contents can't be replaced.
    const [unit] = await unitsOf(id);
    await openRefund(id, unit!.orderItemId, unit!.id);
    await takeIn({ ...unpaid, paymentState: 'PAID', paidAt: new Date(), items: [line('1', sku, 3)] });
    expect(await act(`orders/${id}/buy-held-units`)).toEqual(refused('ORDER_HAS_REFUND'));
    await db.refundLine.deleteMany();
    await db.refund.deleteMany();
    expect(await attention(id)).toEqual({ ORDER_CHANGED: ['buy-held-units', 'close-held-units'] });
    expect(await acknowledge(id, 'ORDER_CHANGED')).toEqual(
      refused('CODE_NEEDS_WORK'),
    );
    expect((await act(`orders/${id}/buy-held-units`)).body.purchaseIds).toHaveLength(1);
    expect(await attention(id)).toEqual({ ORDER_CHANGED: ['acknowledge'] });
  });

  it('is refused for a cancelled order, and for units with any purchase', async () => {
    const cancelled = order({ isLate: true });
    const id = await takeIn(cancelled);
    await takeIn({ ...cancelled, paymentState: 'CANCELLED' });
    expect(await act(`orders/${id}/buy-held-units`)).toEqual(refused('ORDER_CANCELLED'));

    const other = await late({ items: [line('1', sku)] });
    const [unit] = await unitsOf(other);
    await createPurchase(db, unit!.id, { status: 'CANCELLED' });
    expect(await act(`orders/${other}/buy-held-units`)).toEqual(refused('NOTHING_TO_BUY'));
    expect(await act(`orders/${UNKNOWN_ID}/buy-held-units`)).toEqual(refused('ORDER_NOT_FOUND', 404));
    expect(await db.esimPurchase.count()).toBe(1);
  });

  it('takes as many statements for 20 units as for 1', async () => {
    const one = await late({ items: [line('1', sku)] });
    const many = await late({ items: [line('1', sku, 20)] });
    const few = await countQueries(() => act(`orders/${one}/buy-held-units`));
    const all = await countQueries(() => act(`orders/${many}/buy-held-units`));
    expect(all.result.body.purchaseIds).toHaveLength(20);
    expect(all.count).toBe(few.count);
  });
});

describe('closing held units without buying', () => {
  const REASON = 'Served by hand before we took over';
  /** As someone does who has just opened the order, unless they saw other facts. */
  const close = async (id: string, factIds?: string[]) => {
    const { FIRST_SEEN_LATE = [], ORDER_CHANGED = [] } = factIds ? {} : await openFacts(id);
    const seen = factIds ?? [...FIRST_SEEN_LATE, ...ORDER_CHANGED];
    return act(`orders/${id}/close-held-units`, { reason: REASON, factIds: seen });
  };

  it('cancels them once, and says who decided it and why', async () => {
    const received = order({ isLate: true, items: [line('1', sku, 2)] });
    const id = await takeIn(received);
    expect((await detail(id)).actions).toContain('close-held-units');
    const { FIRST_SEEN_LATE: factIds } = await openFacts(id);
    await forget();
    const replies = await Promise.all([1, 2].map(async () => close(id, factIds)));
    const [done, again] = replies.sort((a, b) => a.status - b.status);
    const units = await unitsOf(id);
    const unitIds = units.map((unit) => unit.id);
    expect(done!.status).toBe(200);
    expect([...done!.body.unitIds].sort()).toEqual([...unitIds].sort());
    expect(again).toEqual(refused('NOTHING_TO_CLOSE'));
    expect(units).toMatchObject(Array(2).fill({ status: 'CANCELLED', purchases: [] }));
    expect(await orderOf(id)).toMatchObject({ status: 'CANCELLED', attentionReason: null });
    expect(await events('finance.stale')).toEqual([id]);
    expect(await audits()).toMatchObject([
      {
        actorId: operations.user.id,
        action: 'order.close_held_units',
        entityId: id,
        after: { reason: REASON, codes: ['FIRST_SEEN_LATE'], factIds },
      },
    ]);
    expect((await detail(id)).acknowledged).toMatchObject([{ code: 'FIRST_SEEN_LATE' }]);

    await takeIn(received);
    expect(await orderOf(id)).toMatchObject({ status: 'CANCELLED', attentionReason: null });
    expect(await act(`orders/${id}/buy-held-units`)).toEqual(refused('NOTHING_TO_BUY'));
    expect(await db.esimPurchase.count()).toBe(0);
  });

  it('settles contents that differed until the marketplace reports others, also with a refund', async () => {
    const unpaid = order({ paymentState: 'UNPAID', paidAt: null });
    const id = await takeIn(unpaid);
    await db.refund.create({ data: { orderId: id, channel: 'SHOPEE', reason: 'test' } });
    const paid = { ...unpaid, paymentState: 'PAID' as const, paidAt: new Date() };
    await takeIn({ ...paid, items: [line('1', sku, 3)] });
    expect((await close(id)).status).toBe(200);
    await takeIn({ ...paid, items: [line('1', sku, 3)] });
    expect(await orderOf(id)).toMatchObject({ status: 'CANCELLED', attentionReason: null });
    await takeIn({ ...paid, items: [line('1', sku, 4)] });
    expect(await attention(id)).toEqual({ ORDER_CHANGED: ['acknowledge'] });
  });

  it('completes an order whose other units are delivered', async () => {
    const { id, units } = await issued({
      quantity: 2,
      status: 'NEEDS_ATTENTION',
      attentionReason: 'ORDER_CHANGED',
    });
    const [delivered, held] = units.map((unit) => unit.id);
    await db.esimUnit.update({ where: { id: delivered }, data: { status: 'DELIVERED' } });
    await db.esimPurchase.deleteMany({ where: { unitId: held } });
    await db.esimUnit.update({
      where: { id: held },
      data: { status: 'PENDING', deliveryHold: true },
    });
    expect((await close(id)).body).toEqual({ unitIds: [held] });
    expect(await orderOf(id)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
    expect(await events('order.fulfilled')).toEqual([id]);
  });

  it('keeps FIRST_SEEN_LATE while an item is unknown, so that nothing is bought for it later', async () => {
    const id = await takeIn(
      order({ isLate: true, items: [line('1', sku), line('2', 'NEW-2')] }),
    );
    expect((await close(id)).status).toBe(200);
    expect(Object.keys(await attention(id)).sort()).toEqual(['FIRST_SEEN_LATE', 'UNKNOWN_SKU']);
    const item = await db.orderItem.findFirstOrThrow({ where: { orderId: id, productId: null } });
    await act(`orders/${id}/items/${item.id}/identify`, { productId });
    expect(await db.esimPurchase.count()).toBe(0);
    expect((await close(id)).status).toBe(200);
    expect(await orderOf(id)).toMatchObject({ status: 'CANCELLED', attentionReason: null });
  });

  it('is refused once anything was bought, for an unpaid or cancelled order, and without a reason', async () => {
    const received = order({ isLate: true });
    const id = await takeIn(received);
    const replies = await Promise.all(
      [undefined, '', '   ', 'x'.repeat(501), 7].map(async (reason) =>
        act(`orders/${id}/close-held-units`, { reason, factIds: [] }),
      ),
    );
    expect(replies.map(({ status }) => status)).toEqual(Array(5).fill(400));
    expect((await act(`orders/${id}/close-held-units`, { reason: REASON })).status).toBe(400);
    const [unit] = await unitsOf(id);
    await createPurchase(db, unit!.id, { status: 'CANCELLED' });
    expect(await close(id)).toEqual(refused('NOTHING_TO_CLOSE'));
    await takeIn({ ...received, paymentState: 'CANCELLED' });
    expect(await close(id)).toEqual(refused('ORDER_CANCELLED'));
    const unpaid = await takeIn(order({ paymentState: 'UNPAID', paidAt: null }));
    expect(await close(unpaid)).toEqual(refused('ORDER_NOT_PAID'));
    expect(await close(UNKNOWN_ID, [])).toEqual(refused('ORDER_NOT_FOUND', 404));
    expect(await audits()).toEqual([]);
  });

  it('is refused if the marketplace has reported something else than staff saw', async () => {
    const received = order({ isLate: true });
    const id = await takeIn(received);
    const { FIRST_SEEN_LATE: seen } = await openFacts(id);
    await takeIn({ ...received, items: [line('1', sku, 3)] });
    const reply = await close(id, seen);
    expect(reply).toEqual(refused('CHANGED_SINCE'));
    expect(reply.body.details).toEqual(['ORDER_CHANGED']);
    expect(await unitsOf(id)).toMatchObject([{ status: 'PENDING', deliveryHold: true }]);
    expect(await audits()).toEqual([]);
    expect((await close(id)).status).toBe(200);
    expect(await orderOf(id)).toMatchObject({ status: 'CANCELLED', attentionReason: null });
  });
});

describe('identifying an item', () => {
  const twoUnknown = () => ({
    items: [line('1', 'NEW-1', 2), line('2', sku), line('3', 'NEW-3')],
  });
  const itemOf = async (id: string, externalLineId = '1') =>
    db.orderItem.findFirstOrThrow({ where: { orderId: id, externalLineId } });
  const identify = async (id: string, externalLineId = '1', product = productId) =>
    act(`orders/${id}/items/${(await itemOf(id, externalLineId)).id}/identify`, { productId: product });

  it('adds its units and buys them, with the numbers that were kept for them', async () => {
    const id = await takeIn(order(twoUnknown()));
    await forget();
    expect(await attention(id)).toEqual({ UNKNOWN_SKU: ['identify'] });
    expect((await detail(id)).items.map(({ actions }: { actions: string[] }) => actions)).toEqual([
      ['identify'],
      [],
      ['identify'],
    ]);
    const response = await identify(id);
    expect(response.status).toBe(200);
    expect(await orderOf(id)).toMatchObject({ attentionReason: 'UNKNOWN_SKU' });
    expect(await itemOf(id)).toMatchObject({ sku: 'NEW-1', productId, variationId: null });
    const numbers = (await unitsOf(id)).map(({ purchases }) => purchases[0]!.channelOrderNo);
    expect(numbers.map((number) => number.split('-')[2])).toEqual(['1', '2', '3']);
    expect(await events('purchase.requested')).toEqual([...response.body.purchaseIds].sort());

    // Again changes nothing, and another product is refused.
    expect((await identify(id)).body).toEqual({ unitIds: [], purchaseIds: [] });
    const { id: otherProduct } = await createProduct(db);
    expect(await identify(id, '1', otherProduct)).toEqual(refused('ITEM_ALREADY_IDENTIFIED'));

    expect((await identify(id, '3')).status).toBe(200);
    expect(await orderOf(id)).toMatchObject({ status: 'PROCESSING', attentionReason: null });
    expect(await audits()).toMatchObject([
      { action: 'order.identify_item', entityId: id, after: { sku: 'NEW-1', productId } },
      { action: 'order.identify_item', after: { sku: 'NEW-3' } },
    ]);
  });

  it('buys nothing before the order is paid, and everything then', async () => {
    const unpaid = order({ paymentState: 'UNPAID', paidAt: null, items: [line('1', 'NEW-1')] });
    const id = await takeIn(unpaid);
    expect((await identify(id)).body).toMatchObject({ purchaseIds: [] });
    expect(await unitsOf(id)).toHaveLength(1);
    await takeIn({ ...unpaid, paymentState: 'PAID', paidAt: new Date() });
    expect(await db.esimPurchase.count()).toBe(1);
    expect((await orderOf(id)).attentionReason).toBeNull();
  });

  it('holds the units of an order that was first seen late', async () => {
    const id = await takeIn(order({ isLate: true, items: [line('1', 'NEW-1')] }));
    expect((await identify(id)).body).toMatchObject({ purchaseIds: [] });
    expect(await unitsOf(id)).toMatchObject([{ deliveryHold: true, purchases: [] }]);
    expect(await attention(id)).toEqual({ FIRST_SEEN_LATE: ['buy-held-units', 'close-held-units'] });
    expect((await act(`orders/${id}/buy-held-units`)).body.purchaseIds).toHaveLength(1);
  });

  it('is refused with a product that is not on sale', async () => {
    const id = await takeIn(order({ items: [line('1', 'NEW-1')] }));
    const retired = await createProduct(db, { onSale: false });
    expect(await identify(id, '1', retired.id)).toEqual(refused('PRODUCT_NOT_ON_SALE'));
    expect(await itemOf(id)).toMatchObject({ productId: null });
    expect(await db.esimUnit.count()).toBe(0);
    expect(await audits()).toEqual([]);
  });

  it('is refused for a cancelled order or item, a refund, and what does not exist', async () => {
    const received = order(twoUnknown());
    const id = await takeIn(received);
    expect(await identify(id, '1', UNKNOWN_ID)).toEqual(refused('PRODUCT_NOT_FOUND', 404));
    expect(await act(`orders/${id}/items/${UNKNOWN_ID}/identify`, { productId })).toEqual(
      refused('ITEM_NOT_FOUND', 404),
    );
    await takeIn({ ...received, items: received.items.slice(0, 2), cancelledLineIds: ['3'] });
    expect(await identify(id, '3')).toEqual(refused('ITEM_CANCELLED'));
    await openRefund(id, (await itemOf(id)).id);
    expect(await identify(id)).toEqual(refused('ORDER_HAS_REFUND'));
    await db.refundLine.deleteMany();
    await db.refund.deleteMany();
    await takeIn({ ...received, paymentState: 'CANCELLED' });
    expect(await identify(id)).toEqual(refused('ORDER_CANCELLED'));
    // Nothing is left to do for it then.
    expect(await attention(id)).toMatchObject({ UNKNOWN_SKU: ['acknowledge'] });
  });
});

describe('sending the link again', () => {
  it('clears the flag, and gives the message another 24 hours', async () => {
    const { id, units } = await issued();
    const unitId = units[0]!.id;
    const send = vi.spyOn(worker.app.get(Mailer), 'send').mockRejectedValue(new MailError('MAIL_HTTP_500'));
    await expect(delivery.deliver(unitId)).rejects.toThrow(MailError);
    shift = 25 * HOUR;
    await expect(delivery.deliver(unitId)).rejects.toThrow(UnrecoverableError);
    expect(await orderOf(id)).toMatchObject({ attentionReason: 'DELIVERY_FAILED' });

    expect((await act(`orders/${id}/resend-delivery`)).status).toBe(200);
    expect(await orderOf(id)).toMatchObject({ status: 'PROCESSING', attentionReason: null });
    expect(await events('esim.issued')).toEqual([unitId]);
    expect(await act(`orders/${id}/resend-delivery`)).toEqual(refused('DELIVERY_NOT_FAILED'));
    await expect(delivery.deliver(unitId)).rejects.toThrow(MailError);
    expect((await orderOf(id)).attentionReason).toBeNull();
    // What went wrong before can still be read.
    expect((await detail(id)).items[0].units[0].deliveries[0].error).toContain('MAIL_HTTP_500');
    send.mockRestore();
    expect(await delivery.deliver(unitId)).toBe('SENT');
    expect(await audits()).toMatchObject([{ action: 'order.resend_delivery', entityId: id }]);
  });

  it('takes many orders with a fixed number of statements, and names those it left out', async () => {
    const one = await undeliverable();
    const many = await Promise.all(Array.from({ length: 20 }, () => undeliverable({ quantity: 2 })));
    const fine = await issued();
    const resend = (orderIds: string[]) => act('orders/resend-deliveries', { orderIds });
    const few = await countQueries(() => resend([one.id]));
    const ids = many.map(({ id }) => id);
    const all = await countQueries(() => resend([...ids, ids[0]!, fine.id, UNKNOWN_ID]));
    expect(all.count).toBe(few.count);
    expect(all.result.status).toBe(200);
    expect([...all.result.body.resent].sort()).toEqual([...ids].sort());
    expect(all.result.body.refused).toEqual([
      { orderId: fine.id, code: 'DELIVERY_NOT_FAILED', message: expect.any(String) },
      { orderId: UNKNOWN_ID, code: 'ORDER_NOT_FOUND', message: expect.any(String) },
    ]);
    expect(await db.order.count({ where: { attentionReason: { not: null } } })).toBe(0);
    expect(await events('esim.issued')).toHaveLength(41);
    expect(await audits()).toHaveLength(21);
    expect((await resend(Array(501).fill(UNKNOWN_ID))).status).toBe(400);
    expect((await resend([])).status).toBe(400);
  });
});

describe('a link that staff send', () => {
  const linkOf = (id: string) => {
    const hash = createHmac('sha256', process.env.ORDER_PAGE_SECRET!).update(`v1:${id}`);
    return `${process.env.ORDER_PAGE_URL}/${hash.digest('base64url')}`;
  };

  it('is given out each time it is asked for, on record but never in the log', async () => {
    const { id } = await issued({ buyerEmail: null });
    const replies = [await act(`orders/${id}/page-link`), await act(`orders/${id}/page-link`)];
    expect(replies.map(({ body }) => body)).toEqual(Array(2).fill({ url: linkOf(id) }));
    const saved = await audits();
    expect(saved).toMatchObject(Array(2).fill({ action: 'order.get_page_link', entityId: id }));
    const token = linkOf(id).split('/').at(-1)!;
    expect(JSON.stringify([saved, logs.flatMap((spy) => spy.mock.calls)])).not.toContain(token);
    const page = await admin.get(`/v1/order-page/${token}`);
    expect(page.body.items[0].units[0].qrCode).toMatch(/^LPA:/);
  });

  it.each(['NO_BUYER_EMAIL', 'DELIVERY_FAILED'])('settles %s once they say it is sent', async (code) => {
    const { id, units } = await issued({
      quantity: 2,
      status: 'NEEDS_ATTENTION',
      attentionReason: code,
      buyerEmail: null,
    });
    await db.esimUnit.update({ where: { id: units[1]!.id }, data: { deliveryHold: true } });
    expect((await act(`orders/${id}/mark-sent`)).status).toBe(200);
    expect(await act(`orders/${id}/mark-sent`)).toEqual(refused('NOTHING_TO_MARK'));
    const [sent, held] = await unitsOf(id);
    expect(sent).toMatchObject({
      status: 'DELIVERED',
      deliveredAt: expect.any(Date),
      deliveries: [{ medium: 'STAFF_LINK', status: 'SENT', sentAt: expect.any(Date) }],
    });
    expect(held).toMatchObject({ status: 'ISSUED', deliveries: [] });
    expect(await orderOf(id)).toMatchObject({ status: 'PARTIALLY_DELIVERED', attentionReason: null });
    expect(await events('order.fulfilled')).toEqual([]);
    expect(await audits()).toMatchObject([{ action: 'order.mark_sent', entityId: id }]);
  });

  it('completes the order, so that the marketplace is told', async () => {
    const { id } = await undeliverable();
    await act(`orders/${id}/mark-sent`);
    expect(await orderOf(id)).toMatchObject({ status: 'DELIVERED' });
    expect(await events('order.fulfilled')).toEqual([id]);
    expect(await events('finance.stale')).toEqual([id]);
    const other = await issued();
    expect(await act(`orders/${other.id}/mark-sent`)).toEqual(refused('NOTHING_TO_MARK'));
  });
});

describe('ending the link', () => {
  const pageAt = (url: string) => admin.get(`/v1/order-page/${url.split('/').at(-1)}`);
  const linkOf = async (id: string) => (await act(`orders/${id}/page-link`)).body.url as string;
  const renew = async (id: string) => {
    const { status, body } = await act(`orders/${id}/new-page-link`);
    expect(status).toBe(200);
    return body.url as string;
  };
  const isEnded = async (url: string) => {
    const [ended, unknown] = [await pageAt(url), await pageAt(`x/${'A'.repeat(43)}`)];
    expect(ended.status).toBe(404);
    // Nothing tells that there was an order.
    expect(ended.body).toEqual(unknown.body);
  };

  it('by hand gives another one, and the old one answers as an unknown one', async () => {
    const { id } = await issued();
    const first = await linkOf(id);
    expect((await pageAt(first)).status).toBe(200);
    const second = await renew(id);
    expect(second).not.toBe(first);
    await isEnded(first);
    expect((await pageAt(second)).body.items[0].units[0].qrCode).toMatch(/^LPA:/);
    // It stays until it is ended too.
    expect(await linkOf(id)).toBe(second);
    const third = await renew(id);
    await isEnded(second);
    expect((await pageAt(third)).status).toBe(200);

    const saved = await audits();
    expect(saved.map(({ action }) => action)).toEqual([
      'order.get_page_link',
      'order.renew_page_link',
      'order.get_page_link',
      'order.renew_page_link',
    ]);
    for (const url of [first, second, third]) {
      const token = url.split('/').at(-1)!;
      expect(JSON.stringify([saved, logs.flatMap((spy) => spy.mock.calls)])).not.toContain(token);
    }
  });

  it('comes with another address, and the message there has the new one', async () => {
    const { id, units } = await issued();
    const first = await linkOf(id);
    expect((await act(`orders/${id}/buyer-email`, { email: 'right@example.com' })).body).toEqual({
      changed: true,
      unitsToSend: 1,
      linkEnded: true,
    });
    await isEnded(first);
    await delivery.deliver(units[0]!.id);
    const [mail] = await mocks.mails();
    expect(mail!.text).toContain(await linkOf(id));
    expect(mail!.text).not.toContain(first);
    expect((await pageAt(await linkOf(id))).status).toBe(200);
  });

  it('does not come with the address there was, nor with the first one', async () => {
    const { id } = await issued();
    const first = await linkOf(id);
    await act(`orders/${id}/buyer-email`, { email: BUYER });
    expect(await linkOf(id)).toBe(first);
    // The link may be with the right buyer, in the marketplace's chat.
    const { id: other } = await issued({ buyerEmail: null });
    const chat = await linkOf(other);
    expect((await act(`orders/${other}/buyer-email`, { email: BUYER })).body).toMatchObject({
      linkEnded: false,
    });
    expect(await linkOf(other)).toBe(chat);
  });

  it('while a message is on its way sends another one', async () => {
    const { id, units } = await issued();
    const mailer = worker.app.get(Mailer);
    const send = mailer.send.bind(mailer);
    let url = '';
    vi.spyOn(mailer, 'send').mockImplementationOnce(async (mail) => {
      url = await renew(id);
      await send(mail);
    });
    await delivery.deliver(units[0]!.id);
    expect((await unitsOf(id))[0]!.status).toBe('ISSUED');
    expect(await events('esim.issued')).toEqual([units[0]!.id]);
    expect(await delivery.deliver(units[0]!.id)).toBe('SENT');
    const [old, now] = await mocks.mails();
    expect(old!.text).not.toContain(url);
    expect(now!.text).toContain(url);
  });

  it('at the same moment as asking for it never brings the old one back', async () => {
    const { id } = await issued();
    const first = await linkOf(id);
    await Promise.all(Array.from({ length: 12 }, (_, n) => (n % 3 ? linkOf(id) : renew(id))));
    await isEnded(first);
    expect((await orderOf(id)).pageLinkVersion).toBe(4);
    expect((await pageAt(await linkOf(id))).status).toBe(200);
  });
});

describe("the buyer's email", () => {
  const NEW = 'right@example.com';
  const change = (id: string, email = NEW) => act(`orders/${id}/buyer-email`, { email });

  it.each([
    ['NO_BUYER_EMAIL', null],
    ['DELIVERY_FAILED', BUYER],
  ])('settles %s, and delivers what is ready', async (code, buyerEmail) => {
    const { id, units } = await issued({ status: 'NEEDS_ATTENTION', attentionReason: code, buyerEmail });
    expect((await change(id)).body).toMatchObject({ changed: true, unitsToSend: 1 });
    expect((await change(id)).body).toMatchObject({ changed: false, unitsToSend: 0 });
    expect(await events('esim.issued')).toEqual([units[0]!.id]);
    expect(await delivery.deliver(units[0]!.id)).toBe('SENT');
    expect(await mocks.mails()).toMatchObject([{ to: NEW }]);
    expect(await detail(id)).toMatchObject({ buyerEmail: NEW, status: 'DELIVERED', attention: [] });
    const saved = await audits();
    expect(saved).toMatchObject([
      { action: 'order.change_buyer_email', entityId: id, after: { changed: ['buyerEmail'] } },
    ]);
    expect(JSON.stringify(saved)).not.toContain('@');
    const found = await finance.get('/admin/orders', { buyerEmail: NEW.toUpperCase() });
    expect(found.body.items).toHaveLength(1);
  });

  it('stays when the channel repeats what it said before', async () => {
    const received = order();
    const id = await takeIn(received);
    await change(id);
    await takeIn(received);
    expect(await detail(id)).toMatchObject({ buyerEmail: NEW, attention: [] });

    // Not even when the new address fails too.
    await db.order.update({
      where: { id },
      data: { attentionReason: 'DELIVERY_FAILED', status: 'NEEDS_ATTENTION' },
    });
    await takeIn(received);
    expect(await detail(id)).toMatchObject({ buyerEmail: NEW, status: 'NEEDS_ATTENTION' });
    await takeIn({ ...received, buyerEmail: 'third@example.com' });
    expect(await detail(id)).toMatchObject({ buyerEmail: 'third@example.com', attention: [] });
  });

  it('does not turn a repeat from our website into a conflict', async () => {
    const received = order({ channel: 'WEBSITE' });
    const id = await takeIn(received);
    await change(id);
    expect(await takeIn(received)).toBe(id);
    expect(await detail(id)).toMatchObject({ buyerEmail: NEW });
  });

  it('gets its own message when the old one was on its way', async () => {
    const { id, units } = await issued();
    const mailer = worker.app.get(Mailer);
    const send = mailer.send.bind(mailer);
    vi.spyOn(mailer, 'send').mockImplementationOnce(async (mail) => {
      await change(id);
      await send(mail);
    });
    await delivery.deliver(units[0]!.id);
    expect((await unitsOf(id))[0]!.status).toBe('ISSUED');
    expect(await delivery.deliver(units[0]!.id)).toBe('SENT');
    expect((await mocks.mails()).map(({ to }) => to)).toEqual([BUYER, NEW]);
  });

  it('is refused for a cancelled order, and when it is no address', async () => {
    const { id } = await issued({ cancelledAt: new Date() });
    expect(await change(id)).toEqual(refused('ORDER_CANCELLED'));
    expect((await change(id, 'nonsense')).status).toBe(400);
    expect(JSON.stringify((await change(id, 'nonsense')).body)).not.toContain('nonsense');
  });
});

describe('acknowledging', () => {
  it('keeps ORDER_CHANGED away until the marketplace reports something else', async () => {
    const received = order();
    const id = await takeIn(received);
    const changed = { ...received, items: [line('1', sku, 2)] };
    await takeIn(changed);
    expect(await attention(id)).toEqual({ ORDER_CHANGED: ['acknowledge'] });
    expect((await acknowledge(id, 'ORDER_CHANGED')).status).toBe(200);
    expect((await acknowledge(id, 'ORDER_CHANGED')).status).toBe(200);
    expect(await audits()).toMatchObject([
      { action: 'order.acknowledge', entityId: id, after: { codes: ['ORDER_CHANGED'] } },
    ]);
    await takeIn(changed);
    const seen = await detail(id);
    expect(seen).toMatchObject({ status: 'PROCESSING', attention: [] });
    expect(seen.acknowledged).toEqual([
      {
        code: 'ORDER_CHANGED',
        by: { id: operations.user.id, name: operations.user.name },
        at: expect.any(String),
      },
    ]);
    await takeIn({ ...received, items: [line('1', sku, 3)] });
    expect(await attention(id)).toEqual({ ORDER_CHANGED: ['acknowledge'] });
  });

  it('is refused for ORDER_CHANGED while an item is unknown, which would then be bought', async () => {
    const received = order({ items: [line('1', sku), line('2', 'NEW-3')] });
    const id = await takeIn(received);
    await takeIn({ ...received, items: [line('1', sku, 2), line('2', 'NEW-3')] });
    expect(await attention(id)).toMatchObject({ ORDER_CHANGED: [] });
    const reply = await acknowledge(id, 'ORDER_CHANGED');
    expect(reply).toEqual(refused('CODE_NEEDS_WORK'));
    await takeIn({ ...received, paymentState: 'CANCELLED' });
    expect((await acknowledge(id, 'ORDER_CHANGED')).status).toBe(200);
  });

  it('names the facts seen, and is refused if there are others by then', async () => {
    const received = order();
    const id = await takeIn(received);
    await takeIn({ ...received, items: [line('1', sku, 2)] });
    const before = await openFacts(id);
    expect(before).toEqual({ ORDER_CHANGED: [expect.any(String)] });
    expect((await detail(id)).attention[0].facts[0].raisedAt).toEqual(expect.any(String));
    await takeIn({ ...received, items: [line('1', sku, 3)] });

    const send = (factIds: string[]) =>
      act(`orders/${id}/acknowledge`, { codes: [{ code: 'ORDER_CHANGED', factIds }] });
    const response = await send(before.ORDER_CHANGED!);
    expect(response).toEqual(refused('CHANGED_SINCE'));
    expect(response.body).toMatchObject({
      message: 'This has changed, look again',
      details: ['ORDER_CHANGED'],
    });
    expect(await send([])).toEqual(refused('CHANGED_SINCE'));
    expect(await db.attentionFact.count({ where: { acknowledgedAt: { not: null } } })).toBe(0);
    expect(await audits()).toEqual([]);

    const now = (await openFacts(id)).ORDER_CHANGED!;
    expect(now).toHaveLength(2);
    expect((await send(now)).status).toBe(200);
    expect(await attention(id)).toEqual({});
    const [saved] = await audits();
    const { factIds } = saved!.after as { factIds: string[] };
    expect([...factIds].sort()).toEqual([...now].sort());
    expect((await act(`orders/${id}/acknowledge`, { codes: ['ORDER_CHANGED'] })).status).toBe(400);
  });

  it('forgets what a code was about once that has ended by itself', async () => {
    const { id, units } = await issued({ quantity: 2 });
    await db.esimUnit.updateMany({ data: { status: 'PURCHASING' } });
    await db.esimPurchase.updateMany({
      data: { status: 'SUBMITTED', iccid: null, qrCode: null, providerOrderNo: null },
    });
    const report = async (unitId: string, code: string) => {
      const { idempotencyKey } = await db.esimPurchase.findFirstOrThrow({ where: { unitId } });
      const esim = { orderNo: `PV-${unitId}`, iccid: unitId, qrCode: 'LPA:1$x' };
      await worker.app.get(IssueService).applyResult({ idempotencyKey, code, esim });
    };
    await report(units[0]!.id, '5044');
    await report(units[0]!.id, '0000');
    expect(await attention(id)).toEqual({});
    await report(units[1]!.id, '5044');
    expect((await openFacts(id)).PURCHASE_FAILED).toHaveLength(1);
  });

  it('of other contents before the payment does not hide that nothing was bought at it', async () => {
    const unpaid = order({ paymentState: 'UNPAID', paidAt: null });
    const id = await takeIn(unpaid);
    await db.refund.create({ data: { orderId: id, channel: 'SHOPEE', reason: 'test' } });
    const changed = { ...unpaid, items: [line('1', sku, 3)] };
    await takeIn(changed);
    expect((await acknowledge(id, 'ORDER_CHANGED')).status).toBe(200);
    expect(await attention(id)).toEqual({});

    const paid = { ...changed, paymentState: 'PAID' as const, paidAt: new Date() };
    await takeIn(paid);
    expect(await unitsOf(id)).toMatchObject([{ deliveryHold: true, purchases: [] }]);
    expect(await orderOf(id)).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attentionReason: 'ORDER_CHANGED',
    });
    // Once it is settled, the next polls don't bring it back.
    await db.refund.deleteMany();
    await act(`orders/${id}/buy-held-units`);
    expect((await acknowledge(id, 'ORDER_CHANGED')).status).toBe(200);
    await takeIn(paid);
    expect(await attention(id)).toEqual({});
  });

  it('keeps LATE_PURCHASE away until the purchase is found sold another time', async () => {
    const { id, units } = await issued();
    const unitId = units[0]!.id;
    await db.esimPurchase.updateMany({
      data: { status: 'FAILED', iccid: null, qrCode: null, resolvedAt: new Date() },
    });
    const first = await db.esimPurchase.findFirstOrThrow({ where: { unitId } });
    await createPurchase(db, unitId, { attemptNo: 2, status: 'SUBMITTED' });
    await db.esimUnit.update({ where: { id: unitId }, data: { status: 'PURCHASING' } });
    const find = async () => {
      const { providerOrderNo, failureReportedAt } = await db.esimPurchase.findUniqueOrThrow({
        where: { id: first.id },
      });
      const known = { providerOrderNo, failureReportedAt };
      await worker.app
        .get(LatePurchaseService)
        .saveLatePurchases(unitId, [{ id: first.id, orderNo: 'PV-LATE', known }]);
    };
    await find();
    expect((await acknowledge(id, 'LATE_PURCHASE')).status).toBe(200);
    await worker.app.get(IssueService).applyResult({
      idempotencyKey: first.idempotencyKey,
      code: '5044',
      orderNo: 'PV-LATE',
    });
    expect(await attention(id)).toEqual({});
    shift = 1000;
    await find();
    expect(await attention(id)).toEqual({ LATE_PURCHASE: ['acknowledge'] });
  });

  it('keeps SURPLUS_ESIM away until the spare one is sold another time', async () => {
    const { id, units } = await issued();
    const { idempotencyKey } = await createPurchase(db, units[0]!.id, {
      attemptNo: 2,
      status: 'FAILED',
    });
    const report = async (code: string) => {
      const esim = { orderNo: 'PV-SPARE', iccid: `SPARE-${shift}`, qrCode: 'LPA:1$spare' };
      await worker.app.get(IssueService).applyResult({ idempotencyKey, code, esim });
    };
    await report('0000');
    expect((await acknowledge(id, 'SURPLUS_ESIM')).status).toBe(200);
    await report('0000');
    expect(await attention(id)).toEqual({});
    // The provider takes it back. A purchase with an eSIM can't fail, so this is one without.
    await db.esimPurchase.update({
      where: { idempotencyKey },
      data: { iccid: null, qrCode: null },
    });
    await report('5044');
    shift = 1000;
    await report('0000');
    expect(await attention(id)).toEqual({ SURPLUS_ESIM: ['record-credit', 'acknowledge'] });
  });

  it('keeps PAID_AFTER_CANCEL away', async () => {
    const received = order();
    const id = await takeIn({ ...received, paymentState: 'CANCELLED' });
    await takeIn(received);
    await acknowledge(id, 'PAID_AFTER_CANCEL');
    await takeIn(received);
    expect(await orderOf(id)).toMatchObject({ status: 'CANCELLED', attentionReason: null });
    await takeIn({ ...received, paidAt: new Date(Date.now() + HOUR) });
    expect(await orderOf(id)).toMatchObject({ attentionReason: 'PAID_AFTER_CANCEL' });
  });

  it('keeps an ESIM_CONFLICT away while the provider repeats it', async () => {
    const { id, units } = await issued();
    const { idempotencyKey } = await db.esimPurchase.findFirstOrThrow({ where: { unitId: units[0]!.id } });
    const report = (iccid: string) =>
      worker.app.get(IssueService).applyResult({
        idempotencyKey,
        code: '0000',
        esim: { orderNo: 'PV-OTHER', iccid, qrCode: 'LPA:1$other' },
      });
    await report('OTHER-1');
    expect(await attention(id)).toEqual({ ESIM_CONFLICT: ['acknowledge'] });
    await acknowledge(id, 'ESIM_CONFLICT');
    await report('OTHER-1');
    expect(await attention(id)).toEqual({});
    await report('OTHER-2');
    expect(await attention(id)).toEqual({ ESIM_CONFLICT: ['acknowledge'] });
    expect(JSON.stringify(await db.attentionFact.findMany())).not.toContain('OTHER-');
  });

  it.each([
    ['SURPLUS_ESIM', { status: 'SURPLUS' }],
    ['LATE_PURCHASE', { status: 'FAILED', boughtLateAt: new Date() }],
  ] as const)('settles %s', async (code, purchase) => {
    const { id, units } = await issued({ status: 'NEEDS_ATTENTION', attentionReason: code });
    await createPurchase(db, units[0]!.id, { attemptNo: 2, ...purchase });
    expect((await acknowledge(id, code)).status).toBe(200);
    expect(await orderOf(id)).toMatchObject({ status: 'PROCESSING', attentionReason: null });
    expect(await events('finance.stale')).toEqual([id]);
  });

  it('settles a failed purchase only of a cancelled item, whose unit is cancelled then', async () => {
    const { id, units } = await issued({
      quantity: 2,
      status: 'NEEDS_ATTENTION',
      attentionReason: 'PURCHASE_FAILED',
    });
    await db.esimUnit.update({ where: { id: units[0]!.id }, data: { status: 'FAILED' } });
    expect(await acknowledge(id, 'PURCHASE_FAILED')).toEqual(refused('CODE_NEEDS_WORK'));
    await db.orderItem.updateMany({ where: { orderId: id }, data: { cancelledAt: new Date() } });
    expect((await acknowledge(id, 'PURCHASE_FAILED')).status).toBe(200);
    const failed = await db.esimUnit.findUniqueOrThrow({ where: { id: units[0]!.id } });
    expect(failed.status).toBe('CANCELLED');
    expect((await orderOf(id)).attentionReason).toBeNull();
  });

  it('settles CONFIRM_FAILED for good', async () => {
    const { id } = await issued({ status: 'NEEDS_ATTENTION', attentionReason: 'CONFIRM_FAILED' });
    await db.esimUnit.updateMany({ data: { status: 'DELIVERED' } });
    expect(await attention(id)).toEqual({ CONFIRM_FAILED: ['retry-confirmation', 'acknowledge'] });
    await acknowledge(id, 'CONFIRM_FAILED');
    expect(await orderOf(id)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
    shift = HOUR;
    expect((await worker.app.get(Sweeper).runOnce())['channel-confirmations']).toBe(0);
  });

  it.each([
    'UNKNOWN_SKU',
    'CANCELLED_AFTER_PURCHASE',
    'PURCHASE_DELAYED',
    'NO_BUYER_EMAIL',
    'DELIVERY_FAILED',
  ])('is refused for %s, also together with others', async (code) => {
    const { id } = await issued({
      status: 'NEEDS_ATTENTION',
      attentionReason: `SURPLUS_ESIM,${code}`,
    });
    if (code === 'UNKNOWN_SKU') {
      await db.orderItem.updateMany({ where: { orderId: id }, data: { productId: null } });
    }
    const response = await acknowledge(id, 'SURPLUS_ESIM', code);
    expect(response).toEqual(refused('CODE_NEEDS_WORK'));
    expect(response.body.details).toEqual([code]);
    expect((await orderOf(id)).attentionReason).toBe(`SURPLUS_ESIM,${code}`);
    expect((await acknowledge(id, 'NONSENSE')).status).toBe(400);
    expect(await audits()).toEqual([]);
  });
});

describe('an eSIM sold for a unit that is over', () => {
  const CODE = 'BOUGHT_FOR_ENDED_UNIT';
  const esim = { orderNo: 'PV-LATE', iccid: 'LATE-1', qrCode: 'LPA:1$late' };
  const apply = (idempotencyKey: string, code: string, orderNo = esim.orderNo) =>
    worker.app.get(IssueService).applyResult(
      code === '0000' ? { idempotencyKey, code, esim } : { idempotencyKey, code, orderNo },
    );
  /** Staff note that nothing was bought for a cancelled order, whose unit is cancelled with that. */
  const giveUp = async (received: NormalisedOrder, id: string) => {
    await takeIn({ ...received, paymentState: 'CANCELLED' });
    expect((await acknowledge(id, 'PURCHASE_FAILED')).status).toBe(200);
    expect(await unitsOf(id)).toMatchObject([{ status: 'CANCELLED' }]);
    expect(Object.keys(await attention(id))).toEqual(['CANCELLED_AFTER_PURCHASE']);
  };
  const givenUp = async () => {
    const received = order();
    const id = await takeIn(received);
    const { idempotencyKey } = (await unitsOf(id))[0]!.purchases[0]!;
    await db.esimPurchase.updateMany({ data: { status: 'SUBMITTED' } });
    await apply(idempotencyKey, '5044');
    await giveUp(received, id);
    return { id, idempotencyKey };
  };

  it('is shown when a webhook reports it, until it is acknowledged', async () => {
    const { id, idempotencyKey } = await givenUp();
    await apply(idempotencyKey, '0000');
    expect(await unitsOf(id)).toMatchObject([
      { status: 'CANCELLED', purchases: [{ status: 'SUCCEEDED' }] },
    ]);
    expect(await attention(id)).toEqual({ CANCELLED_AFTER_PURCHASE: [], [CODE]: ['record-credit', 'acknowledge'] });
    expect((await acknowledge(id, CODE)).status).toBe(200);
    await apply(idempotencyKey, '0000');
    expect(Object.keys(await attention(id))).toEqual(['CANCELLED_AFTER_PURCHASE']);
    expect(await events('esim.issued')).toEqual([]);
  });

  it('is shown when a lookup finds it, and once per sale', async () => {
    const received = order();
    const id = await takeIn(received);
    const { id: purchaseId, idempotencyKey } = (await unitsOf(id))[0]!.purchases[0]!;
    const client = worker.app.get(ProviderClient);
    const createOrderAtProvider = client.createOrder.bind(client);
    vi.spyOn(client, 'createOrder').mockImplementationOnce(async (...args) => {
      await apply(idempotencyKey, '5044');
      await giveUp(received, id);
      return createOrderAtProvider(...args);
    });
    await worker.app.get(PurchaseService).submit(purchaseId);
    expect(await unitsOf(id)).toMatchObject([
      { status: 'CANCELLED', purchases: [{ status: 'SUBMITTED' }] },
    ]);
    expect(await attention(id)).toMatchObject({ [CODE]: ['acknowledge'] });
    await acknowledge(id, CODE);

    // The provider takes the sale back, and then sells it another time.
    const { providerOrderNo } = await db.esimPurchase.findUniqueOrThrow({ where: { id: purchaseId } });
    const issue = (code: string) =>
      worker.app.get(IssueService).applyResult({
        idempotencyKey,
        code,
        orderNo: providerOrderNo!,
        ...(code === '0000' && { esim: { ...esim, orderNo: providerOrderNo! } }),
      });
    await issue('5044');
    expect(await attention(id)).not.toHaveProperty(CODE);
    shift = 1000;
    await issue('0000');
    expect(await attention(id)).toMatchObject({ [CODE]: ['record-credit', 'acknowledge'] });
  });

  it('is not shown again when the eSIM of a sale that was acknowledged comes', async () => {
    const { id, idempotencyKey } = await givenUp();
    const purchase = await db.esimPurchase.findUniqueOrThrow({ where: { idempotencyKey } });
    const { providerOrderNo, failureReportedAt } = purchase;
    const known = { providerOrderNo, failureReportedAt };
    await worker.app
      .get(LatePurchaseService)
      .saveLatePurchases(purchase.unitId, [{ id: purchase.id, orderNo: esim.orderNo, known }]);
    expect(await attention(id)).toMatchObject({ [CODE]: ['acknowledge'] });
    await acknowledge(id, CODE);
    shift = 1000;
    await apply(idempotencyKey, '0000');
    expect(await unitsOf(id)).toMatchObject([{ purchases: [{ status: 'SUCCEEDED' }] }]);
    expect(Object.keys(await attention(id))).toEqual(['CANCELLED_AFTER_PURCHASE']);
  });

  it('is shown for each of two that a refunded unit gets', async () => {
    const { id, units } = await issued();
    const unitId = units[0]!.id;
    await db.esimPurchase.updateMany({
      data: { status: 'FAILED', iccid: null, qrCode: null, resolvedAt: new Date() },
    });
    const first = await db.esimPurchase.findFirstOrThrow({ where: { unitId } });
    const second = await createPurchase(db, unitId, { attemptNo: 2, status: 'SUBMITTED' });
    await db.esimUnit.update({ where: { id: unitId }, data: { status: 'REFUNDED' } });
    await worker.app.get(IssueService).applyResult({
      idempotencyKey: second.idempotencyKey,
      code: '0000',
      esim: { orderNo: 'PV-2', iccid: 'LATE-2', qrCode: 'LPA:1$2' },
    });
    expect(await attention(id)).toEqual({ [CODE]: ['record-credit', 'acknowledge'] });
    await acknowledge(id, CODE);
    await db.esimPurchase.update({ where: { id: first.id }, data: { providerOrderNo: null } });
    await apply(first.idempotencyKey, '0000');
    expect(await attention(id)).toEqual({ SURPLUS_ESIM: ['record-credit', 'acknowledge'], [CODE]: ['record-credit', 'acknowledge'] });
  });

  it('is no longer shown for a sale that was taken back, although another one stands', async () => {
    const { id, units } = await issued({ quantity: 2 });
    const unitIds = units.map((unit) => unit.id);
    await db.esimPurchase.updateMany({
      data: { status: 'SUBMITTED', providerOrderNo: null, iccid: null, qrCode: null },
    });
    await db.esimUnit.updateMany({ data: { status: 'REFUNDED' } });
    const purchases = await db.esimPurchase.findMany({ where: { unitId: { in: unitIds } } });
    // Both failed, and were sold after all. Their eSIMs aren't here yet.
    await Promise.all(purchases.map((each) => apply(each.idempotencyKey, '5044', each.id)));
    const failed = await db.esimPurchase.findMany();
    await Promise.all(
      failed.map(({ id: purchaseId, unitId, providerOrderNo, failureReportedAt }) =>
        worker.app.get(LatePurchaseService).saveLatePurchases(unitId, [
          { id: purchaseId, orderNo: providerOrderNo!, known: { providerOrderNo, failureReportedAt } },
        ]),
      ),
    );
    const before = (await openFacts(id))[CODE]!;
    expect(before).toHaveLength(2);
    await apply(purchases[0]!.idempotencyKey, '5044', purchases[0]!.id);
    const after = (await openFacts(id))[CODE]!;
    expect(after).toHaveLength(1);
    expect(before).toContain(after[0]);
    await apply(purchases[1]!.idempotencyKey, '5044', purchases[1]!.id);
    expect(await openFacts(id)).not.toHaveProperty(CODE);
  });

  it('is left to CANCELLED_AFTER_PURCHASE when that was raised for this purchase', async () => {
    const received = order();
    const id = await takeIn(received);
    const { idempotencyKey } = (await unitsOf(id))[0]!.purchases[0]!;
    await db.esimPurchase.updateMany({ data: { status: 'SUBMITTED' } });
    await db.esimUnit.updateMany({ data: { status: 'PURCHASING' } });
    await takeIn({ ...received, paymentState: 'CANCELLED' });
    await db.esimUnit.updateMany({ data: { status: 'CANCELLED' } });
    await apply(idempotencyKey, '0000');
    expect(Object.keys(await attention(id))).toEqual(['CANCELLED_AFTER_PURCHASE']);
  });
});

describe('telling the marketplace again', () => {
  it('starts the 24 hours again, and clears the flag', async () => {
    const { id } = await issued({ status: 'NEEDS_ATTENTION', attentionReason: 'CONFIRM_FAILED' });
    await db.esimUnit.updateMany({ data: { status: 'DELIVERED' } });
    await db.outboxEvent.create({
      data: {
        type: 'order.fulfilled',
        entityId: id,
        publishedAt: new Date(Date.now() - 30 * HOUR),
      },
    });
    expect((await act(`orders/${id}/retry-confirmation`)).status).toBe(200);
    expect(await act(`orders/${id}/retry-confirmation`)).toEqual(refused('CONFIRMATION_NOT_FAILED'));
    expect(await orderOf(id)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
    const [event, ...others] = await db.outboxEvent.findMany({ where: { type: 'order.fulfilled' } });
    expect(others).toEqual([]);
    vi.spyOn(worker.app.get(ChannelAdapters).of('SHOPEE'), 'confirmFulfilment').mockRejectedValue(
      new Error('HTTP 500'),
    );
    await db.outboxEvent.updateMany({ data: { publishedAt: new Date() } });
    await expect(worker.handlers.handle('order.fulfilled', id, event!.id)).rejects.toThrow();
    expect((await orderOf(id)).attentionReason).toBeNull();
    expect(await audits()).toMatchObject([{ action: 'order.retry_confirmation', entityId: id }]);
  });
});

describe('failed fetches', () => {
  const failed = (externalId: string) =>
    db.marketplaceFetch.create({
      data: {
        channel: 'LAZADA',
        kind: 'ORDER',
        externalId,
        status: 'FAILED',
        requestedAt: new Date(),
        firstTriedAt: new Date(Date.now() - 25 * HOUR),
        attempts: 40,
        lastError: 'HTTP 500',
      },
    });

  it('are listed, newest first, and retried once', async () => {
    const [first, second] = [await failed('A1'), await failed('A2')];
    await db.runInTransaction((tx) =>
      app.get(MarketplaceFetches).request(tx, 'SHOPEE', 'ORDER', ['FINE']),
    );
    await forget();
    const page = await finance.get('/admin/marketplace-fetches', { limit: 1 });
    expect(page.body).toMatchObject({
      items: [{ id: second.id, channel: 'LAZADA', kind: 'ORDER', externalId: 'A2', lastError: 'HTTP 500' }],
      nextCursor: second.id,
    });
    const next = await finance.get('/admin/marketplace-fetches', { cursor: second.id });
    expect(next.body).toMatchObject({ items: [{ id: first.id }], nextCursor: null });

    const retry = (id: string) => act(`marketplace-fetches/${id}/retry`);
    const replies = await Promise.all([retry(first.id), retry(first.id)]);
    const [done, again] = replies.sort((a, b) => a.status - b.status);
    expect(done!.status).toBe(200);
    expect(again).toEqual(refused('FETCH_NOT_FAILED'));
    expect(await retry(UNKNOWN_ID)).toEqual(refused('FETCH_NOT_FOUND', 404));
    expect(await events('order.fetch')).toEqual(['LAZADA:ORDER:A1']);
    expect(await db.marketplaceFetch.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({
      status: 'PENDING',
      attempts: 0,
      firstTriedAt: null,
    });
    expect(await audits()).toMatchObject([
      { action: 'marketplace_fetch.retry', entity: 'MarketplaceFetch', entityId: first.id },
    ]);
  });
});
