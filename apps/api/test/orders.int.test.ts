import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { money } from '@esim/domain';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../src/db/prisma.service.js';
import { type NormalisedOrder, OrderIntakeService } from '../src/orders/order-intake.service.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { createListing, createProduct } from './helpers/factories.js';

const PAID_AT = '2026-12-24T10:00:00.000Z';
const times = <T>(count: number, make: (index: number) => T) =>
  Array.from({ length: count }, (_, index) => make(index));

let testApp: TestApp;
let db: PrismaService;
let intake: OrderIntakeService;
/** Website SKUs, then Shopee ones. */
let A: string;
let B: string;
let SHOPEE: string;
let SHOPEE_B: string;

beforeAll(async () => {
  // Nothing listens on the port: orders have to be accepted while the queue is down.
  testApp = await startTestApp({ VALKEY_URL: 'redis://127.0.0.1:1' });
  db = testApp.db;
  intake = testApp.app.get(OrderIntakeService);
  const [a, b] = [await createProduct(db), await createProduct(db, { netPriceUsd: '5.10' })];
  const listing = await createListing(db, { channel: 'WEBSITE', productIds: [a.id, b.id] });
  [A, B] = listing.variations.map((variation) => variation.sku) as [string, string];
  const onShopee = await createListing(db, { channel: 'SHOPEE', productIds: [a.id, b.id] });
  [SHOPEE, SHOPEE_B] = onShopee.variations.map((variation) => variation.sku) as [string, string];
});

afterAll(async () => {
  await testApp?.close();
});

beforeEach(async () => {
  await db.$executeRaw`
    TRUNCATE "Order", "OrderItem", "EsimUnit", "EsimPurchase", "OutboxEvent", "PricingSetting"
    CASCADE`;
  await db.pricingSetting.create({ data: { markup: '1.5', usdMyrRate: '4' } });
});

const counts = async () => {
  const [orders, items, units, purchases, purchaseEvents] = await Promise.all([
    db.order.count(),
    db.orderItem.count(),
    db.esimUnit.count(),
    db.esimPurchase.count(),
    db.outboxEvent.count({ where: { type: 'purchase.requested' } }),
  ]);
  return { orders, items, units, purchases, purchaseEvents };
};

/** Everything a repeat could change, `updatedAt` included. */
const everything = () =>
  Promise.all([
    db.order.findMany(),
    db.orderItem.findMany({ orderBy: { id: 'asc' } }),
    db.esimUnit.findMany({ orderBy: { id: 'asc' } }),
    db.esimPurchase.findMany({ orderBy: { id: 'asc' } }),
    db.outboxEvent.findMany({ orderBy: { id: 'asc' } }),
  ]);

const onlyOrder = () => db.order.findFirstOrThrow();
const purchaseStatuses = async () =>
  (await db.esimPurchase.findMany({ orderBy: { channelOrderNo: 'asc' } })).map((p) => p.status);
const unitStatuses = async () =>
  (await db.esimUnit.findMany({ orderBy: { id: 'asc' } })).map((unit) => unit.status);

type Line = { lineId?: string; sku?: string; quantity?: number; unitPriceMyr?: string };

const order = ({ items = [{}], ...rest }: { items?: Line[] } & Record<string, unknown> = {}) => ({
  orderId: randomUUID(),
  buyerName: 'Test Buyer',
  buyerEmail: 'buyer@example.com',
  paidAt: PAID_AT,
  ...rest,
  items: items.map((item, index) => ({
    lineId: String(index + 1),
    sku: A,
    quantity: 1,
    unitPriceMyr: '17.28',
    ...item,
  })),
});

const http = () => request(testApp.app.getHttpServer());
const post = (body: string | object, key = process.env.WEBSITE_API_KEY!) =>
  http().post('/v1/orders').set('x-api-key', key).set('content-type', 'application/json').send(body);
const get = (orderId: string) =>
  http().get(`/v1/orders/${orderId}`).set('x-api-key', process.env.WEBSITE_API_KEY!);

describe('POST /v1/orders', () => {
  it('creates one unit and one purchase per eSIM', async () => {
    const res = await post(order({ items: [{ sku: A, quantity: 3 }, { sku: B, quantity: 1 }] }));
    expect(res.status).toBe(201);
    expect(await counts()).toEqual({ orders: 1, items: 2, units: 4, purchases: 4, purchaseEvents: 4 });
  });

  it('saves what was sold, at what price, rate and cost', async () => {
    const body = order({
      orderedAt: '2026-12-24T17:59:00.5+08:00',
      items: [
        { sku: B, quantity: 1, unitPriceMyr: '0.00' },
        { sku: A, quantity: 2, unitPriceMyr: '17.2' },
      ],
    });
    const res = await post(body);
    expect(res.body).toEqual({ id: expect.any(String), orderId: body.orderId });

    expect(await onlyOrder()).toMatchObject({
      id: res.body.id,
      channel: 'WEBSITE',
      externalOrderId: body.orderId,
      status: 'PROCESSING',
      buyerName: 'Test Buyer',
      buyerEmail: 'buyer@example.com',
      orderedAt: new Date('2026-12-24T09:59:00.500Z'),
      paidAt: new Date(PAID_AT),
      cancelledAt: null,
      attentionReason: null,
    });
    const [saved] = await db.$queryRaw`SELECT "grossMyr"::text, "usdMyrRate"::text FROM "Order"` as object[];
    expect(saved).toEqual({ grossMyr: '34.40', usdMyrRate: '4.000000' });

    const purchases = await db.esimPurchase.findMany({
      orderBy: { channelOrderNo: 'asc' },
      include: { unit: { include: { orderItem: { include: { variation: true } } } } },
    });
    expect(
      purchases.map((p) => [
        p.channelOrderNo,
        p.costUsd.toFixed(2),
        p.unit.orderItem.variation!.sku,
        p.unit.unitIndex,
        p.attemptNo,
        p.status,
      ]),
    ).toEqual([
      [`WEB-${body.orderId}-1-A1`, '5.10', B, 1, 1, 'CREATED'],
      [`WEB-${body.orderId}-2-A1`, '2.88', A, 1, 1, 'CREATED'],
      [`WEB-${body.orderId}-3-A1`, '2.88', A, 2, 1, 'CREATED'],
    ]);
    const keys = purchases.map((p) => p.idempotencyKey);
    expect(new Set(keys).size).toBe(3);
    for (const key of keys) expect(key).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-/);
    expect(purchases[1]!.unit.orderItem.titleSnapshot).toMatch(/^Listing \d+, 1GB, 1 Days$/);

    const events = await db.outboxEvent.findMany();
    expect(events.map((event) => [event.type, event.entityId]).sort()).toEqual(
      [
        ['finance.stale', res.body.id],
        ...purchases.map((p) => ['purchase.requested', p.id]),
      ].sort(),
    );
  });

  it('is safe when sent 10 times at once', async () => {
    const sameOrder = order();
    const res = await Promise.all(times(10, () => post(sameOrder)));
    expect(new Set(res.map((r) => r.body.id)).size).toBe(1);
    expect((await counts()).purchases).toBe(1);
    expect(res.map((r) => r.status).sort()).toEqual([...times(9, () => 200), 201]);
  });

  it('takes null for an optional field as left out', async () => {
    const body = order({ buyerName: undefined });
    const res = await post({ ...body, buyerName: null, orderedAt: null });
    expect(res.status).toBe(201);
    expect(await onlyOrder()).toMatchObject({ buyerName: null, orderedAt: new Date(PAID_AT) });
    expect((await post(body)).status).toBe(200);
  });

  it('answers an identical repeat with the same body, and changes nothing', async () => {
    const body = order({ items: [{ quantity: 2 }, { sku: 'NO-SUCH-SKU' }] });
    const first = await post(body);
    const before = await everything();

    const reworded = {
      ...body,
      orderedAt: '2026-12-24T18:00:00+08:00',
      items: [...body.items].reverse(),
    };
    const repeats = [await post(body), await post(reworded)];
    for (const res of repeats) {
      expect(res.status).toBe(200);
      expect(res.body).toEqual(first.body);
    }
    expect(await everything()).toEqual(before);
  });

  it.each<[string, (body: ReturnType<typeof order>) => object]>([
    ['quantity', (b) => ({ items: [{ ...b.items[0]!, quantity: 2 }, b.items[1]] })],
    ['price', (b) => ({ items: [{ ...b.items[0]!, unitPriceMyr: '17.27' }, b.items[1]] })],
    ['SKU', (b) => ({ items: [{ ...b.items[0]!, sku: B }, b.items[1]] })],
    ['unknown SKU', (b) => ({ items: [b.items[0], { ...b.items[1]!, sku: 'OTHER' }] })],
    ['line ID', (b) => ({ items: [{ ...b.items[0]!, lineId: '9' }, b.items[1]] })],
    ['number of lines', (b) => ({ items: [b.items[0]] })],
    ['email', () => ({ buyerEmail: 'other@example.com' })],
    ['name', () => ({ buyerName: undefined })],
    ['payment time', () => ({ paidAt: '2026-12-24T10:00:01Z' })],
    ['order time', () => ({ orderedAt: '2026-12-24T09:00:00Z' })],
  ])('answers 409 when the same ID has a different %s, and changes nothing', async (_, change) => {
    const body = order({ items: [{}, { sku: 'NO-SUCH-SKU' }] });
    await post(body);
    const before = await everything();
    const res = await post({ ...body, ...change(body) });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ code: 'ORDER_CONFLICT', message: expect.any(String) });
    expect(await everything()).toEqual(before);
  });

  it('saves one of two different orders sent at once under one ID', async () => {
    const body = order();
    const res = await Promise.all([post(body), post({ ...body, buyerName: 'Someone Else' })]);
    expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await counts()).purchases).toBe(1);
  });

  it('buys the known items when a SKU is unknown', async () => {
    // The Shopee SKU exists, but not on the website.
    const items = [{ sku: SHOPEE, quantity: 2 }, { sku: A, quantity: 2 }, { sku: 'NO-SUCH-SKU' }];
    const body = order({ items });
    expect((await post(body)).status).toBe(201);
    expect(await counts()).toEqual({ orders: 1, items: 3, units: 2, purchases: 2, purchaseEvents: 2 });
    expect(await onlyOrder()).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attentionReason: 'UNKNOWN_SKU',
    });
    const saved = await db.orderItem.findMany({ orderBy: { externalLineId: 'asc' } });
    expect(saved.map((item) => [item.sku, item.titleSnapshot, item.productId !== null])).toEqual([
      [SHOPEE, SHOPEE, false],
      [A, expect.stringContaining('Listing'), true],
      ['NO-SUCH-SKU', 'NO-SUCH-SKU', false],
    ]);
    // Numbers stay free for the unknown items, in case staff add units to them later.
    const purchases = await db.esimPurchase.findMany({ orderBy: { channelOrderNo: 'asc' } });
    expect(purchases.map((p) => p.channelOrderNo)).toEqual([
      `WEB-${body.orderId}-3-A1`,
      `WEB-${body.orderId}-4-A1`,
    ]);
  });

  it('buys a variation that is no longer active', async () => {
    const { variations } = await createListing(db, { channel: 'WEBSITE' });
    const { id, sku } = variations[0]!;
    await db.listingVariation.update({ where: { id }, data: { active: false } });
    await post(order({ items: [{ sku }] }));
    expect(await counts()).toMatchObject({ units: 1, purchases: 1 });
    expect((await onlyOrder()).attentionReason).toBeNull();
  });

  it('keeps the cost and rate when prices change later', async () => {
    const { variations } = await createListing(db, { channel: 'WEBSITE' });
    const { sku, productId } = variations[0]!;
    // Older, so not the one in use.
    await db.pricingSetting.create({
      data: { markup: '1', usdMyrRate: '3', effectiveFrom: new Date('2020-01-01') },
    });
    const body = order({ items: [{ sku }] });
    await post(body);
    await db.providerProduct.update({ where: { id: productId }, data: { netPriceUsd: '9.99' } });
    await db.pricingSetting.create({ data: { markup: '1.5', usdMyrRate: '5' } });
    expect((await post(body)).status).toBe(200);

    expect((await onlyOrder()).usdMyrRate.toFixed()).toBe('4');
    expect((await db.esimPurchase.findFirstOrThrow()).costUsd.toFixed()).toBe('2.88');
  });

  it('sends as many statements for 50 items as for 1', async () => {
    const send = async (count: number) => {
      const body = order({ items: times(count, () => ({})) });
      const created = await countQueries(() => post(body).then((res) => res.status));
      const repeated = await countQueries(() => post(body).then((res) => res.status));
      return [created, repeated];
    };
    const one = await send(1);
    expect(one.map(({ result }) => result)).toEqual([201, 200]);
    expect(await send(50)).toEqual(one);
    expect((await counts()).purchases).toBe(51);
  });

  it('refuses more than 50 units in one order', async () => {
    const res = await post(order({ items: [{ quantity: 50 }, { quantity: 1 }] }));
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual([
      { path: 'items', message: 'An order can have at most 50 units' },
    ]);
    expect((await post(order({ items: [{ quantity: 50 }] }))).status).toBe(201);
    expect((await counts()).units).toBe(50);
  });

  const withItem = (change: Record<string, unknown>) => {
    const body = order();
    return { ...body, items: [{ ...body.items[0], ...change }] };
  };
  it.each<[string, () => string | object, string?]>([
    ['a price as a JSON number', () => withItem({ unitPriceMyr: 91.5 }), 'items.0.unitPriceMyr'],
    ['3 decimals', () => withItem({ unitPriceMyr: '17.281' }), 'items.0.unitPriceMyr'],
    ['a negative price', () => withItem({ unitPriceMyr: '-1.00' }), 'items.0.unitPriceMyr'],
    ['an exponent', () => withItem({ unitPriceMyr: '1e3' }), 'items.0.unitPriceMyr'],
    ['an amount too large to store', () => withItem({ unitPriceMyr: '9999999999.99', quantity: 2 }), 'items'],
    ['quantity 0', () => withItem({ quantity: 0 }), 'items.0.quantity'],
    ['a fraction of a unit', () => withItem({ quantity: 1.5 }), 'items.0.quantity'],
    ['a quantity as text', () => withItem({ quantity: '1' }), 'items.0.quantity'],
    ['an empty SKU', () => withItem({ sku: '' }), 'items.0.sku'],
    ['a NUL character', () => withItem({ sku: 'hide-me\0' }), 'items.0.sku'],
    ['half a surrogate pair', () => ({ ...order(), buyerName: 'hide-me\ud800' }), 'buyerName'],
    ['a line ID used twice', () => order({ items: [{ lineId: 'x' }, { lineId: 'x' }] }), 'items'],
    ['no items', () => order({ items: [] }), 'items'],
    ['an order ID with a slash', () => order({ orderId: 'hide/me' }), 'orderId'],
    ['an order ID of 61 characters', () => order({ orderId: 'a'.repeat(61) }), 'orderId'],
    ['an empty order ID', () => order({ orderId: '' }), 'orderId'],
    ['a bad email', () => order({ buyerEmail: 'hide-me' }), 'buyerEmail'],
    ['no email', () => order({ buyerEmail: undefined }), 'buyerEmail'],
    ['no payment time', () => order({ paidAt: undefined }), 'paidAt'],
    ['a time without a zone', () => order({ paidAt: '2026-12-24T10:00:00' }), 'paidAt'],
    ['the year 0', () => order({ paidAt: '0000-01-01T00:00:00Z' }), 'paidAt'],
    ['the year 10000', () => order({ orderedAt: '9999-12-31T23:59:59-23:00' }), 'orderedAt'],
    ['an unknown field', () => order({ 'hide-me': 1 }), ''],
    ['a body that is not an object', () => '["hide-me"]', ''],
    ['a body that is not JSON', () => '{"orderId": hide-me}'],
  ])('answers 400 for %s, without repeating the input', async (_, body, path) => {
    const res = await post(body());
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      code: path === undefined ? 'BAD_REQUEST' : 'INVALID_INPUT',
      message: expect.any(String),
      ...(path !== undefined && { details: [{ path, message: expect.any(String) }] }),
    });
    expect(res.text).not.toMatch(/hide|91\.5|1e3/);
    expect((await counts()).orders).toBe(0);
  });

  it('names every missing field when there is no body', async () => {
    const res = await post('');
    expect(res.status).toBe(400);
    expect(res.body.details.map((detail: { path: string }) => detail.path)).toEqual([
      'orderId',
      'buyerEmail',
      'paidAt',
      'items',
    ]);
  });

  it('takes the longest order ID', async () => {
    expect((await post(order({ orderId: 'a-_9'.repeat(15) }))).status).toBe(201);
  });
});

describe('the API key', () => {
  it.each([undefined, '', 'wrong', 'é', `${process.env.WEBSITE_API_KEY}x`])(
    'answers 401 for %s',
    async (key) => {
      const headers: Record<string, string> = key === undefined ? {} : { 'x-api-key': key };
      const replies = await Promise.all([
        http().post('/v1/orders').set(headers).send(order()),
        http().get('/v1/orders/x').set(headers),
      ]);
      for (const res of replies) {
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ code: 'UNAUTHORIZED', message: 'Missing or wrong API key' });
      }
      expect((await counts()).orders).toBe(0);
    },
  );
});

describe('GET /v1/orders/:id', () => {
  it('returns the status of the order and its units, and nothing internal', async () => {
    const body = order({ items: [{ quantity: 2 }, { sku: 'NO-SUCH-SKU' }] });
    await post(body);
    const units = await db.esimUnit.findMany({ orderBy: { unitIndex: 'asc' } });
    const res = await get(body.orderId);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      orderId: body.orderId,
      status: 'NEEDS_ATTENTION',
      items: [
        { lineId: '1', quantity: 2, units: units.map(({ id }) => ({ id, status: 'PENDING' })) },
        { lineId: '2', quantity: 1, units: [] },
      ],
    });
    expect(units).toHaveLength(2);
  });

  it('finds website orders only', async () => {
    await intake.upsert(shopee({ externalOrderId: 'S-1' }));
    for (const res of [await get('S-1'), await get('nope'), await get('%00')]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ code: 'ORDER_NOT_FOUND', message: 'No such order' });
    }
  });
});

describe('errors anywhere in the API', () => {
  it('have one shape, without the path', async () => {
    const res = await http().get('/hide-me');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'NOT_FOUND', message: 'Not Found' });
  });

  it('hide what broke, and log it without buyer details', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    await db.$executeRaw`ALTER TABLE "Order" ADD CONSTRAINT broken CHECK ("grossMyr" < 0)`;
    const res = await post(order());
    await db.$executeRaw`ALTER TABLE "Order" DROP CONSTRAINT broken`;
    const logged = JSON.stringify(error.mock.calls);
    error.mockRestore();

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ code: 'INTERNAL_SERVER_ERROR', message: 'Internal Server Error' });
    expect(logged).toContain('broken');
    expect(logged).not.toMatch(/Test Buyer|buyer@/);
    expect((await counts()).orders).toBe(0);
  });

  it('cover a body that is too large', async () => {
    const res = await post(order({ buyerName: 'a'.repeat(200_000) }));
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' });
  });
});

function shopee(change: Partial<NormalisedOrder> = {}): NormalisedOrder {
  return {
    channel: 'SHOPEE',
    externalOrderId: 'S-1',
    paymentState: 'PAID',
    buyerName: null,
    buyerEmail: null,
    orderedAt: new Date(PAID_AT),
    paidAt: change.paymentState === 'UNPAID' ? null : new Date(PAID_AT),
    items: [
      { externalLineId: '1', sku: SHOPEE, title: 'China eSIM', unitPriceMyr: money('20'), quantity: 2 },
    ],
    ...change,
  };
}
const UNPAID = { paymentState: 'UNPAID', paidAt: null } as const;
const CANCELLED = { paymentState: 'CANCELLED' } as const;

describe('payment states', () => {
  it('buys nothing until an order is paid, and then buys once', async () => {
    const first = await intake.upsert(shopee(UNPAID));
    expect(first.created).toBe(true);
    expect(await counts()).toEqual({ orders: 1, items: 1, units: 2, purchases: 0, purchaseEvents: 0 });
    expect(await onlyOrder()).toMatchObject({ status: 'PENDING_PAYMENT', paidAt: null });

    const repeats = await Promise.all(times(5, () => intake.upsert(shopee())));
    expect(repeats).toEqual(times(5, () => ({ orderId: first.orderId, created: false })));
    expect(await counts()).toEqual({ orders: 1, items: 1, units: 2, purchases: 2, purchaseEvents: 2 });
    expect(await onlyOrder()).toMatchObject({ status: 'PROCESSING', paidAt: new Date(PAID_AT) });
    const purchases = await db.esimPurchase.findMany({ orderBy: { channelOrderNo: 'asc' } });
    expect(purchases.map((p) => p.channelOrderNo)).toEqual(['SHP-S-1-1-A1', 'SHP-S-1-2-A1']);
    expect((await db.orderItem.findFirstOrThrow()).titleSnapshot).toBe('China eSIM');
  });

  it('takes the rate at intake and the cost at purchase', async () => {
    const { variations } = await createListing(db, { channel: 'SHOPEE' });
    const { sku, productId } = variations[0]!;
    const items = [{ ...shopee().items[0]!, sku, quantity: 1 }];
    await intake.upsert(shopee({ ...UNPAID, items }));
    await db.providerProduct.update({ where: { id: productId }, data: { netPriceUsd: '3.33' } });
    await db.pricingSetting.create({ data: { markup: '1.5', usdMyrRate: '5' } });
    await intake.upsert(shopee({ items }));
    expect((await onlyOrder()).usdMyrRate.toFixed()).toBe('4');
    expect((await db.esimPurchase.findFirstOrThrow()).costUsd.toFixed()).toBe('3.33');
  });

  it('records the time of intake when a paid order has no payment time', async () => {
    await intake.upsert(shopee({ paidAt: null }));
    await intake.upsert(shopee({ paidAt: null }));
    expect((await onlyOrder()).paidAt).toBeInstanceOf(Date);
    expect(await counts()).toMatchObject({ purchases: 2, purchaseEvents: 2 });
  });

  it.each([
    ['UNPAID', [UNPAID, UNPAID]],
    ['PAID', [{}, {}]],
    ['a late UNPAID after PAID', [{}, UNPAID]],
    ['CANCELLED', [CANCELLED, CANCELLED]],
    ['CANCELLED after PAID', [{}, CANCELLED, CANCELLED]],
    ['a late UNPAID after CANCELLED', [CANCELLED, UNPAID]],
    ['PAID after CANCELLED', [CANCELLED, {}, {}]],
  ])('changes nothing on a repeat: %s', async (_, states) => {
    const last = states.pop()!;
    await states.reduce<Promise<unknown>>(
      (before, state) => before.then(() => intake.upsert(shopee(state))),
      Promise.resolve(),
    );
    const before = await everything();
    expect((await intake.upsert(shopee(last))).created).toBe(false);
    expect(await everything()).toEqual(before);
  });

  it.each([
    ['unpaid', UNPAID, 0],
    ['paid', {}, 2],
  ])('cancels an %s order that nothing was bought for', async (_, state, purchases) => {
    const { orderId } = await intake.upsert(shopee(state));
    await db.outboxEvent.deleteMany();
    await intake.upsert(shopee(CANCELLED));
    expect(await unitStatuses()).toEqual(['CANCELLED', 'CANCELLED']);
    expect(await purchaseStatuses()).toEqual(times(purchases, () => 'CANCELLED'));
    expect(await onlyOrder()).toMatchObject({ status: 'CANCELLED', attentionReason: null });
    expect(await db.outboxEvent.findMany()).toMatchObject([
      { type: 'finance.stale', entityId: orderId },
    ]);
  });

  it('holds what was already bought when an order is cancelled', async () => {
    const items = [{ ...shopee().items[0]!, quantity: 5 }];
    await intake.upsert(shopee({ items }));
    const units = await db.esimUnit.findMany({ orderBy: { unitIndex: 'asc' } });
    const progress = [
      ['PENDING', 'CREATED'],
      ['PURCHASING', 'SUBMITTED'],
      ['ISSUED', 'SUCCEEDED'],
      ['DELIVERED', 'SUCCEEDED'],
      ['FAILED', 'FAILED'],
    ] as const;
    await Promise.all(
      progress.map(([unit, purchase], index) =>
        db.esimUnit.update({
          where: { id: units[index]!.id },
          data: { status: unit, purchases: { updateMany: { where: {}, data: { status: purchase } } } },
        }),
      ),
    );
    await intake.upsert(shopee({ ...CANCELLED, items }));

    const after = await db.esimUnit.findMany({
      orderBy: { unitIndex: 'asc' },
      include: { purchases: true },
    });
    expect(after.map((u) => [u.status, u.purchases[0]!.status, u.deliveryHold])).toEqual([
      ['CANCELLED', 'CANCELLED', false],
      ['PURCHASING', 'SUBMITTED', true],
      ['ISSUED', 'SUCCEEDED', true],
      ['DELIVERED', 'SUCCEEDED', true],
      ['FAILED', 'FAILED', true],
    ]);
    expect(await onlyOrder()).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attentionReason: 'CANCELLED_AFTER_PURCHASE',
    });
  });

  it('leaves nothing for a worker to claim when the cancellation comes first', async () => {
    const items = [{ ...shopee().items[0]!, quantity: 1 }];
    await intake.upsert(shopee({ items }));
    const { id, unitId } = await db.esimPurchase.findFirstOrThrow();
    const waiting = (count: number) =>
      vi.waitFor(async () => {
        const [row] = await db.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        expect(row!.waiting).toBe(count);
      });
    let cancelling: Promise<unknown> | undefined;
    let claiming: Promise<number> | undefined;
    await db.$transaction(async (tx) => {
      // Stops the cancellation once it has the unit.
      await tx.$executeRaw`SELECT 1 FROM "EsimPurchase" WHERE id = ${id}::uuid FOR UPDATE`;
      cancelling = intake.upsert(shopee({ ...CANCELLED, items }));
      await waiting(1);
      // The claim of spec 7.2.
      claiming = db.$executeRaw`
        UPDATE "EsimUnit" SET status = 'PURCHASING', "updatedAt" = now()
        WHERE id = ${unitId}::uuid AND status = 'PENDING' AND NOT "deliveryHold"`.then((n) => n);
      await waiting(2);
    });
    await cancelling;
    expect(await claiming).toBe(0);
    expect(await unitStatuses()).toEqual(['CANCELLED']);
    expect(await purchaseStatuses()).toEqual(['CANCELLED']);
    expect(await onlyOrder()).toMatchObject({ status: 'CANCELLED', attentionReason: null });
  });

  it('waits for a worker that is sending a purchase, and then holds it', async () => {
    await intake.upsert(shopee());
    const [unit] = await db.esimUnit.findMany({ orderBy: { unitIndex: 'asc' } });
    let cancelling: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      await tx.esimUnit.update({ where: { id: unit!.id }, data: { status: 'PURCHASING' } });
      cancelling = intake.upsert(shopee(CANCELLED));
      await vi.waitFor(async () => {
        const [row] = await db.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        expect(row!.waiting).toBe(1);
      });
      await tx.esimPurchase.updateMany({
        where: { unitId: unit!.id },
        data: { status: 'SUBMITTED' },
      });
    });
    await cancelling;
    expect(await unitStatuses()).toEqual(expect.arrayContaining(['PURCHASING', 'CANCELLED']));
    expect((await purchaseStatuses()).sort()).toEqual(['CANCELLED', 'SUBMITTED']);
    expect((await onlyOrder()).attentionReason).toBe('CANCELLED_AFTER_PURCHASE');
  });

  it.each([
    ['never paid', [CANCELLED]],
    ['paid before', [{}, CANCELLED]],
  ])('buys nothing when PAID follows CANCELLED, %s', async (_, [first, second]) => {
    await intake.upsert(shopee(first));
    if (second) await intake.upsert(shopee(second));
    const before = await counts();
    await intake.upsert(shopee());
    expect(await counts()).toEqual(before);
    expect(await purchaseStatuses()).not.toContain('CREATED');
    expect(await unitStatuses()).toEqual(['CANCELLED', 'CANCELLED']);
    expect(await onlyOrder()).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attentionReason: 'PAID_AFTER_CANCEL',
    });
  });

  it('remembers a cancellation when every SKU was unknown', async () => {
    const items = [{ ...shopee().items[0]!, sku: 'NO-SUCH-SKU' }];
    await intake.upsert(shopee({ ...CANCELLED, items }));
    await intake.upsert(shopee({ items }));
    expect((await onlyOrder()).attentionReason).toBe('UNKNOWN_SKU,PAID_AFTER_CANCEL');
  });

  it.each([
    ['a new order', false],
    ['an unpaid order', true],
  ])('leaves nothing to buy when PAID and CANCELLED arrive at once for %s', async (_, exists) => {
    const ids = times(10, (index) => ({ externalOrderId: `S-${index}` }));
    if (exists) await Promise.all(ids.map((id) => intake.upsert(shopee({ ...UNPAID, ...id }))));
    const results = await Promise.all(
      ids.flatMap((id) => [
        intake.upsert(shopee(id)),
        intake.upsert(shopee({ ...CANCELLED, ...id })),
      ]),
    );
    expect(new Set(results.map((result) => result.orderId)).size).toBe(10);
    expect(await unitStatuses()).toEqual(times(20, () => 'CANCELLED'));
    expect((await purchaseStatuses()).filter((status) => status !== 'CANCELLED')).toEqual([]);
    for (const saved of await db.order.findMany()) {
      expect([saved.status, saved.attentionReason]).toEqual(
        saved.paidAt ? ['CANCELLED', null] : ['NEEDS_ATTENTION', 'PAID_AFTER_CANCEL'],
      );
    }
  });
});

describe('marketplace orders', () => {
  it.each<[string, (item: NormalisedOrder['items'][number]) => NormalisedOrder['items']]>([
    ['quantity', (item) => [{ ...item, quantity: 3 }]],
    ['price', (item) => [{ ...item, unitPriceMyr: money('1') }]],
    ['SKU', (item) => [{ ...item, sku: 'NO-SUCH-SKU' }]],
    ['line', (item) => [item, { ...item, externalLineId: '2' }]],
  ])('records a changed %s without applying it', async (_, change) => {
    await intake.upsert(shopee());
    const [, ...before] = await everything();
    const changed = shopee({ items: change(shopee().items[0]!) });
    await intake.upsert(changed);
    await intake.upsert(changed);
    const [[saved], ...after] = await everything();
    expect(after).toEqual(before);
    expect(saved).toMatchObject({ status: 'NEEDS_ATTENTION', attentionReason: 'ORDER_CHANGED' });
    expect(saved!.grossMyr.toFixed()).toBe('40');
  });

  it('keeps an earlier reason when it adds one', async () => {
    const [item] = shopee().items;
    const items = [item!, { ...item!, externalLineId: '2', sku: 'NO-SUCH-SKU' }];
    await intake.upsert(shopee({ items }));
    await intake.upsert(shopee({ items: [{ ...item!, quantity: 1 }, items[1]!] }));
    expect((await onlyOrder()).attentionReason).toBe('UNKNOWN_SKU,ORDER_CHANGED');
  });

  it('notices a changed SKU on a line whose SKU was unknown', async () => {
    const [item] = shopee().items;
    await intake.upsert(shopee({ items: [{ ...item!, sku: 'UNKNOWN-1' }] }));
    await intake.upsert(shopee({ items: [{ ...item!, sku: 'UNKNOWN-2' }] }));
    expect((await db.orderItem.findFirstOrThrow()).sku).toBe('UNKNOWN-1');
    expect((await onlyOrder()).attentionReason).toBe('UNKNOWN_SKU,ORDER_CHANGED');
  });

  it('flags new buyer details once bought, but not a new title or details left out', async () => {
    await intake.upsert(shopee({ buyerName: 'Test Buyer', buyerEmail: 'buyer@example.com' }));
    const items = [{ ...shopee().items[0]!, title: 'New title' }];
    await intake.upsert(shopee({ items }));
    expect((await onlyOrder()).attentionReason).toBeNull();
    await intake.upsert(shopee({ items, buyerName: 'Someone Else' }));
    expect(await onlyOrder()).toMatchObject({
      buyerName: 'Test Buyer',
      attentionReason: 'ORDER_CHANGED',
    });
  });

  it.each([
    ['UNPAID', UNPAID],
    ['PAID', {}],
  ])('fills in buyer details that arrive later, without a flag: %s', async (_, state) => {
    await intake.upsert(shopee(state));
    const [[before], ...others] = await everything();
    await intake.upsert(shopee({ ...state, buyerName: 'Test Buyer' }));
    await intake.upsert(shopee({ ...state, buyerEmail: 'buyer@example.com' }));
    const [[after], ...othersAfter] = await everything();
    expect(after).toEqual({
      ...before,
      buyerName: 'Test Buyer',
      buyerEmail: 'buyer@example.com',
      updatedAt: expect.any(Date),
    });
    expect(othersAfter).toEqual(others);
  });

  it('keeps the id to reach the buyer by, also one that arrives later', async () => {
    await intake.upsert(shopee(UNPAID));
    await intake.upsert(shopee({ buyerExternalId: '77' }));
    expect(await onlyOrder()).toMatchObject({ buyerExternalId: '77', attentionReason: null });
    const before = await everything();
    await intake.upsert(shopee());
    expect(await everything()).toEqual(before);
    await intake.upsert(shopee({ externalOrderId: 'S-2', buyerExternalId: '78' }));
    expect(await db.order.count({ where: { buyerExternalId: '78' } })).toBe(1);
  });

  it('delivers what is ready once there is a way to reach the buyer', async () => {
    await intake.upsert(shopee());
    await db.esimUnit.updateMany({ data: { status: 'ISSUED' } });
    await db.order.updateMany({
      data: { attentionReason: 'NO_BUYER_EMAIL', status: 'NEEDS_ATTENTION' },
    });
    await intake.upsert(shopee({ buyerExternalId: '77' }));
    expect((await onlyOrder()).attentionReason).toBeNull();
    expect(await db.outboxEvent.count({ where: { type: 'esim.issued' } })).toBe(2);
  });

  it('fills in no buyer details of a cancelled order', async () => {
    await intake.upsert(shopee(CANCELLED));
    await intake.upsert(shopee({ buyerName: 'Test Buyer' }));
    expect(await onlyOrder()).toMatchObject({
      buyerName: null,
      attentionReason: 'PAID_AFTER_CANCEL',
    });
  });

  it('has no unit limit', async () => {
    const items = [{ ...shopee().items[0]!, quantity: 120 }];
    await intake.upsert(shopee({ items }));
    expect(await counts()).toMatchObject({ units: 120, purchases: 120, purchaseEvents: 120 });
  });

  it('refuses an ID that would not fit the provider, and saves nothing', async () => {
    // "SHP-" and "-2-A999" leave 89 of the 100 characters.
    await intake.upsert(shopee({ externalOrderId: 'x'.repeat(89) }));
    const before = await everything();
    await expect(intake.upsert(shopee({ externalOrderId: 'y'.repeat(90) }))).rejects.toThrow(
      'too long',
    );
    expect(await everything()).toEqual(before);
    const [purchase] = await db.esimPurchase.findMany();
    expect(purchase!.channelOrderNo).toHaveLength(98);
  });

  it('fails instead of losing a line whose ID is used twice', async () => {
    const [item] = shopee().items;
    await expect(intake.upsert(shopee({ items: [item!, item!] }))).rejects.toThrow();
    expect((await counts()).orders).toBe(0);
  });

  it('refuses to guess a rate when none is set', async () => {
    await db.pricingSetting.deleteMany();
    await expect(intake.upsert(shopee())).rejects.toThrow('No pricing setting');
    expect((await counts()).orders).toBe(0);
  });
});

describe('an order that changes before it is bought', () => {
  type Item = NormalisedOrder['items'][number];
  const line = (change: Partial<Item> = {}): Item => ({ ...shopee().items[0]!, ...change });
  const second = () => line({ externalLineId: '2', sku: SHOPEE_B, quantity: 1 });
  const contents = async () => {
    const items = await db.orderItem.findMany({
      orderBy: { externalLineId: 'asc' },
      include: { units: { orderBy: { unitIndex: 'asc' } } },
    });
    return items.map((item) => [
      item.externalLineId,
      item.sku,
      item.unitPriceMyr.toFixed(2),
      item.quantity,
      item.units.map((unit) => unit.unitIndex),
    ]);
  };

  it.each<[string, () => Item[], () => Item[], () => unknown[], string, number]>([
    [
      'quantity 3 becoming 1',
      () => [line({ quantity: 3 })],
      () => [line({ quantity: 1 })],
      () => [['1', SHOPEE, '20.00', 1, [1]]],
      '20',
      1,
    ],
    [
      'an item added',
      () => [line()],
      () => [line(), second()],
      () => [['1', SHOPEE, '20.00', 2, [1, 2]], ['2', SHOPEE_B, '20.00', 1, [1]]],
      '60',
      3,
    ],
    [
      'an item removed',
      () => [line(), second()],
      () => [second()],
      () => [['2', SHOPEE_B, '20.00', 1, [1]]],
      '20',
      1,
    ],
    [
      'a price changed',
      () => [line()],
      () => [line({ unitPriceMyr: money('15.5') })],
      () => [['1', SHOPEE, '15.50', 2, [1, 2]]],
      '31',
      2,
    ],
  ])('takes the paid version: %s', async (_, unpaid, paid, expected, gross, purchases) => {
    const { orderId } = await intake.upsert(shopee({ ...UNPAID, items: unpaid() }));
    await db.outboxEvent.deleteMany();
    const again = await intake.upsert(shopee({ items: paid() }));
    expect(again).toEqual({ orderId, created: false });

    expect(await contents()).toEqual(expected());
    expect(await onlyOrder()).toMatchObject({ status: 'PROCESSING', attentionReason: null });
    expect((await onlyOrder()).grossMyr.toFixed()).toBe(gross);
    expect(await counts()).toMatchObject({ purchases, purchaseEvents: purchases });
    expect(await purchaseStatuses()).toEqual(times(purchases, () => 'CREATED'));
    expect(await db.outboxEvent.count({ where: { type: 'finance.stale' } })).toBe(1);

    const before = await everything();
    await intake.upsert(shopee({ items: paid() }));
    expect(await everything()).toEqual(before);
  });

  it('replaces the contents of an order that is still unpaid, without buying', async () => {
    await intake.upsert(shopee({ ...UNPAID, buyerName: 'Old', buyerEmail: 'old@example.com' }));
    const items = [line({ quantity: 1 }), second()];
    const changed = shopee({ ...UNPAID, items, buyerName: 'New', buyerEmail: null });
    await intake.upsert(changed);
    expect(await contents()).toEqual([
      ['1', SHOPEE, '20.00', 1, [1]],
      ['2', SHOPEE_B, '20.00', 1, [1]],
    ]);
    expect(await onlyOrder()).toMatchObject({
      status: 'PENDING_PAYMENT',
      attentionReason: null,
      buyerName: 'New',
      // Left out, which doesn't mean removed.
      buyerEmail: 'old@example.com',
    });
    expect((await counts()).purchases).toBe(0);

    const before = await everything();
    await intake.upsert(changed);
    expect(await everything()).toEqual(before);
  });

  it('takes the buyer of the paid version', async () => {
    await intake.upsert(shopee({ ...UNPAID, buyerName: 'Old', buyerEmail: 'old@example.com' }));
    await intake.upsert(shopee({ buyerName: 'New', buyerEmail: 'new@example.com' }));
    expect(await onlyOrder()).toMatchObject({
      buyerName: 'New',
      buyerEmail: 'new@example.com',
      attentionReason: null,
    });
    expect((await counts()).purchases).toBe(2);
  });

  it('buys an item whose SKU is replaced by a known one', async () => {
    await intake.upsert(shopee({ ...UNPAID, items: [line({ sku: 'NO-SUCH-SKU' })] }));
    expect((await onlyOrder()).attentionReason).toBe('UNKNOWN_SKU');
    await intake.upsert(shopee());
    expect(await onlyOrder()).toMatchObject({ status: 'PROCESSING', attentionReason: null });
    expect((await counts()).purchases).toBe(2);
  });

  it('buys an item whose SKU we have added since', async () => {
    const { variations } = await createListing(db, { channel: 'SHOPEE' });
    const { id } = variations[0]!;
    const sku = `LATER-${randomUUID()}`;
    await intake.upsert(shopee({ ...UNPAID, items: [line({ sku })] }));
    const before = await everything();
    await intake.upsert(shopee({ ...UNPAID, items: [line({ sku })] }));
    expect(await everything()).toEqual(before);

    await db.listingVariation.update({ where: { id }, data: { sku } });
    await intake.upsert(shopee({ items: [line({ sku })] }));
    expect(await onlyOrder()).toMatchObject({ status: 'PROCESSING', attentionReason: null });
    expect((await counts()).purchases).toBe(2);
  });

  it('flags an item whose new SKU is unknown, and buys the others', async () => {
    await intake.upsert(shopee({ ...UNPAID, items: [line(), second()] }));
    await intake.upsert(shopee({ items: [line({ sku: 'NO-SUCH-SKU' }), second()] }));
    expect(await onlyOrder()).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attentionReason: 'UNKNOWN_SKU',
    });
    expect((await counts()).purchases).toBe(1);
  });

  it('buys nothing more for a changed repeat after the purchase', async () => {
    await intake.upsert(shopee({ ...UNPAID, items: [line({ quantity: 3 })] }));
    await intake.upsert(shopee({ items: [line({ quantity: 1 })] }));
    const [, ...before] = await everything();
    await intake.upsert(shopee({ items: [line({ quantity: 5 }), second()] }));
    const [[saved], ...after] = await everything();
    expect(after).toEqual(before);
    expect(saved).toMatchObject({ status: 'NEEDS_ATTENTION', attentionReason: 'ORDER_CHANGED' });
  });

  it('keeps the paid contents when nothing could be bought for them', async () => {
    const items = [line({ sku: 'NO-SUCH-SKU' })];
    await intake.upsert(shopee({ items }));
    await intake.upsert(shopee(UNPAID));
    expect(await contents()).toEqual([['1', 'NO-SUCH-SKU', '20.00', 2, []]]);
    expect((await onlyOrder()).attentionReason).toBe('UNKNOWN_SKU');
  });

  it.each([
    ['a late UNPAID after PAID', [{}], UNPAID],
    ['UNPAID after CANCELLED', [CANCELLED], UNPAID],
    ['CANCELLED after CANCELLED', [CANCELLED], CANCELLED],
    ['UNPAID after PAID and CANCELLED', [{}, CANCELLED], UNPAID],
  ])('ignores a stale version with other contents: %s', async (_, [first, then], stale) => {
    await intake.upsert(shopee(first));
    if (then) await intake.upsert(shopee(then));
    const before = await everything();
    const items = [line({ quantity: 5, unitPriceMyr: money('1') }), second()];
    await intake.upsert(shopee({ ...stale, items, buyerName: 'Old', buyerEmail: 'old@example.com' }));
    expect(await everything()).toEqual(before);
  });

  it.each([
    ['unpaid', UNPAID],
    ['paid', {}],
  ])('only cancels, order %s, when the cancelled version has other contents', async (_, state) => {
    await intake.upsert(shopee(state));
    const items = [line({ quantity: 5 }), second()];
    await intake.upsert(shopee({ ...CANCELLED, items, buyerName: 'Other' }));
    expect(await contents()).toEqual([['1', SHOPEE, '20.00', 2, [1, 2]]]);
    expect(await unitStatuses()).toEqual(['CANCELLED', 'CANCELLED']);
    const saved = await onlyOrder();
    expect(saved).toMatchObject({ status: 'CANCELLED', attentionReason: null, buyerName: null });
    expect(saved.grossMyr.toFixed()).toBe('40');
  });

  it('never buys contents that were not paid for, even when it cannot replace them', async () => {
    const { orderId } = await intake.upsert(shopee({ ...UNPAID, items: [line({ quantity: 3 })] }));
    await db.refund.create({ data: { orderId, channel: 'SHOPEE', reason: 'test' } });
    const paid = shopee({ items: [line({ quantity: 1 })] });
    await intake.upsert(paid);

    expect(await contents()).toEqual([['1', SHOPEE, '20.00', 3, [1, 2, 3]]]);
    expect(await counts()).toMatchObject({ units: 3, purchases: 0, purchaseEvents: 0 });
    expect((await db.esimUnit.findMany()).map((unit) => unit.deliveryHold)).toEqual([true, true, true]);
    expect(await onlyOrder()).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attentionReason: 'ORDER_CHANGED',
      paidAt: new Date(PAID_AT),
    });

    const before = await everything();
    await intake.upsert(paid);
    await intake.upsert(shopee({ items: [line({ quantity: 3 })] }));
    expect(await everything()).toEqual(before);
  });

  it('keeps the contents once a refund exists', async () => {
    const { orderId } = await intake.upsert(shopee(UNPAID));
    await db.refund.create({ data: { orderId, channel: 'SHOPEE', reason: 'test' } });
    await intake.upsert(shopee({ ...UNPAID, items: [line({ quantity: 1 })] }));
    expect(await contents()).toEqual([['1', SHOPEE, '20.00', 2, [1, 2]]]);
    expect((await onlyOrder()).attentionReason).toBe('ORDER_CHANGED');
  });

  it('removes the profit of the old items, and keeps what the marketplace reported', async () => {
    const { orderId } = await intake.upsert(shopee(UNPAID));
    const { id: orderItemId } = await db.orderItem.findFirstOrThrow();
    const zero = { costMyr: '0', providerCreditMyr: '0', buyerRefundMyr: '0' };
    await db.orderItemFinance.create({
      data: {
        orderId,
        orderItemId,
        orderDate: new Date('2026-12-24'),
        channel: 'SHOPEE',
        earnedMyr: '40',
        profitMyr: '40',
        unitsSold: 2,
        unitsRefunded: 0,
        ...zero,
      },
    });
    await db.settlementEntry.create({
      data: {
        orderId,
        orderItemId,
        source: 'SHOPEE',
        externalId: 'E-1',
        type: 'FEE',
        amountMyr: '-1',
        occurredAt: new Date(),
      },
    });
    await intake.upsert(shopee({ items: [line({ quantity: 1 })] }));
    expect(await db.orderItemFinance.count()).toBe(0);
    expect(await db.settlementEntry.findMany()).toMatchObject([{ orderId, orderItemId: null }]);
    expect((await counts()).purchases).toBe(1);
  });

  it.each([
    ['a new order', false],
    ['a stored order', true],
  ])('ends with the paid contents when both versions arrive at once for %s', async (_, exists) => {
    const ids = times(10, (index) => ({ externalOrderId: `S-${index}` }));
    if (exists) await Promise.all(ids.map((id) => intake.upsert(shopee({ ...UNPAID, ...id }))));
    const unpaid = [line({ quantity: 3 })];
    const paid = [line({ quantity: 1 }), second()];
    await Promise.all(
      ids.flatMap((id) => [
        intake.upsert(shopee({ ...UNPAID, ...id, items: unpaid })),
        intake.upsert(shopee({ ...id, items: paid })),
      ]),
    );
    expect(await contents()).toEqual([
      ...times(10, () => ['1', SHOPEE, '20.00', 1, [1]]),
      ...times(10, () => ['2', SHOPEE_B, '20.00', 1, [1]]),
    ]);
    expect(await counts()).toEqual({ orders: 10, items: 20, units: 20, purchases: 20, purchaseEvents: 20 });
    for (const saved of await db.order.findMany()) {
      expect(saved.grossMyr.toFixed()).toBe('40');
      expect(saved.attentionReason).toBeNull();
    }
  });

  it.each([
    ['pay for', UNPAID, {}],
    ['cancel', {}, CANCELLED],
  ])('sends as many statements to %s 50 items as 1', async (_, before, after) => {
    const count = async (size: number) => {
      const id = { externalOrderId: `S-${size}` };
      const items = times(size, (index) => line({ externalLineId: String(index), quantity: 1 }));
      await intake.upsert(shopee({ ...before, ...id, items }));
      return (await countQueries(() => intake.upsert(shopee({ ...after, ...id, items })))).count;
    };
    const one = await count(1);
    expect(await count(50)).toBe(one);
    expect(await purchaseStatuses()).toHaveLength(51);
  });

  it('sends as many statements to replace 50 items as 1', async () => {
    const replace = async (count: number) => {
      const id = { externalOrderId: `S-${count}` };
      const items = (quantity: number) =>
        times(count, (index) => line({ externalLineId: String(index), quantity }));
      await intake.upsert(shopee({ ...UNPAID, ...id, items: items(2) }));
      return (await countQueries(() => intake.upsert(shopee({ ...id, items: items(1) })))).count;
    };
    const one = await replace(1);
    expect(await replace(50)).toBe(one);
    expect((await counts()).purchases).toBe(51);
  });
});

describe('an order first seen late', () => {
  it('is held, with nothing bought, and stays that way', async () => {
    await intake.upsert(shopee({ isLate: true }));
    expect(await onlyOrder()).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attentionReason: 'FIRST_SEEN_LATE',
      paidAt: new Date(PAID_AT),
    });
    expect(await counts()).toMatchObject({ units: 2, purchases: 0, purchaseEvents: 0 });
    expect(await db.esimUnit.count({ where: { deliveryHold: true } })).toBe(2);
    const before = await everything();
    await intake.upsert(shopee({ isLate: true }));
    await intake.upsert(shopee());
    expect(await everything()).toEqual(before);
  });

  it('is not one we already knew as paid', async () => {
    await intake.upsert(shopee());
    const before = await everything();
    await intake.upsert(shopee({ isLate: true }));
    expect(await everything()).toEqual(before);
  });
});

describe('cancelled items', () => {
  type Item = NormalisedOrder['items'][number];
  const line = (id: string, change: Partial<Item> = {}): Item => ({
    ...shopee().items[0]!,
    externalLineId: id,
    quantity: 1,
    ...change,
  });
  const both = () => [line('1'), line('2')];
  const oneLeft = () => ({ items: [line('2')], cancelledLineIds: ['1'] });
  const unitOf = (externalLineId: string) =>
    db.esimUnit.findFirstOrThrow({
      where: { orderItem: { externalLineId } },
      include: { purchases: true },
    });
  const setUnit = async (
    externalLineId: string,
    status: 'PURCHASING' | 'ISSUED' | 'DELIVERED' | 'FAILED',
    purchase: 'SUBMITTED' | 'SUCCEEDED' | 'FAILED',
  ) => {
    const { id } = await unitOf(externalLineId);
    await db.esimUnit.update({ where: { id }, data: { status } });
    await db.esimPurchase.updateMany({ where: { unitId: id }, data: { status: purchase } });
  };

  it.each([
    ['PURCHASING', 'SUBMITTED'],
    ['ISSUED', 'SUCCEEDED'],
    ['DELIVERED', 'SUCCEEDED'],
    ['FAILED', 'FAILED'],
  ] as const)('go on hold when their unit is %s, and the others go on', async (status, purchase) => {
    await intake.upsert(shopee({ items: both() }));
    await setUnit('1', status, purchase);
    await intake.upsert(shopee(oneLeft()));
    expect(await unitOf('1')).toMatchObject({
      status,
      deliveryHold: true,
      purchases: [{ status: purchase }],
    });
    expect(await unitOf('2')).toMatchObject({
      status: 'PENDING',
      deliveryHold: false,
      purchases: [{ status: 'CREATED' }],
    });
    expect((await onlyOrder()).attentionReason).toBe('CANCELLED_AFTER_PURCHASE');
    expect((await onlyOrder()).grossMyr.toFixed()).toBe('20');

    // Staff settle it. The same version again must not undo that.
    await db.esimUnit.updateMany({ data: { deliveryHold: false } });
    await db.order.updateMany({ data: { attentionReason: null, status: 'PROCESSING' } });
    const before = await everything();
    await intake.upsert(shopee(oneLeft()));
    expect(await everything()).toEqual(before);
  });

  it('wait for a worker that is sending their purchase, and are then held', async () => {
    await intake.upsert(shopee({ items: both() }));
    const { id } = await unitOf('1');
    let cancelling: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      await tx.esimUnit.update({ where: { id }, data: { status: 'PURCHASING' } });
      cancelling = intake.upsert(shopee(oneLeft()));
      await vi.waitFor(async () => {
        const [row] = await db.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        expect(row!.waiting).toBe(1);
      });
      await tx.esimPurchase.updateMany({ where: { unitId: id }, data: { status: 'SUBMITTED' } });
    });
    await cancelling;
    expect(await unitOf('1')).toMatchObject({ status: 'PURCHASING', deliveryHold: true });
    expect((await onlyOrder()).attentionReason).toBe('CANCELLED_AFTER_PURCHASE');
  });

  it('are cancelled too by a version that is otherwise too old to count', async () => {
    await intake.upsert(shopee({ items: both() }));
    await intake.upsert(shopee({ ...UNPAID, ...oneLeft() }));
    expect(await unitOf('1')).toMatchObject({ status: 'CANCELLED' });
    expect(await unitOf('2')).toMatchObject({ status: 'PENDING' });
    expect(await onlyOrder()).toMatchObject({ status: 'PROCESSING', paidAt: new Date(PAID_AT) });
  });

  it('are no change when an older version still lists them', async () => {
    await intake.upsert(shopee({ items: both() }));
    await intake.upsert(shopee(oneLeft()));
    const before = await everything();
    await intake.upsert(shopee({ items: both() }));
    expect(await everything()).toEqual(before);
  });

  it('do not hide a change of another item', async () => {
    await intake.upsert(shopee({ items: both() }));
    await intake.upsert(
      shopee({ ...oneLeft(), items: [line('2', { unitPriceMyr: money('1') })] }),
    );
    expect((await onlyOrder()).attentionReason).toBe('ORDER_CHANGED');
    expect(await unitOf('1')).toMatchObject({ status: 'CANCELLED' });
  });

  it('take UNKNOWN_SKU with them, and the order can still end as delivered', async () => {
    await intake.upsert(shopee({ items: [line('1', { sku: 'NO-SUCH-SKU' }), line('2')] }));
    expect((await onlyOrder()).attentionReason).toBe('UNKNOWN_SKU');
    await setUnit('2', 'DELIVERED', 'SUCCEEDED');
    await intake.upsert(shopee(oneLeft()));
    expect(await onlyOrder()).toMatchObject({ status: 'DELIVERED', attentionReason: null });
  });

  it('are left alone once the whole order is cancelled', async () => {
    await intake.upsert(shopee({ items: both() }));
    await intake.upsert(shopee({ ...CANCELLED, items: both() }));
    const [[saved]] = await everything();
    await intake.upsert(shopee(oneLeft()));
    expect((await onlyOrder()).grossMyr).toEqual(saved!.grossMyr);
    expect((await onlyOrder()).attentionReason).toBe('PAID_AFTER_CANCEL');
  });

  it('take as many statements for 50 as for 1', async () => {
    const run = async (size: number) => {
      const id = { externalOrderId: `S-${size}` };
      const items = times(size + 1, (index) => line(String(index)));
      await intake.upsert(shopee({ ...id, items }));
      const cancelledLineIds = items.slice(1).map((item) => item.externalLineId);
      const version = shopee({ ...id, items: items.slice(0, 1), cancelledLineIds });
      return (await countQueries(() => intake.upsert(version))).count;
    };
    expect(await run(50)).toBe(await run(1));
  });
});

describe('estimated prices', () => {
  const priced = (priceIsEstimate: boolean, change: Partial<NormalisedOrder> = {}) =>
    shopee({ items: [{ ...shopee().items[0]!, priceIsEstimate }], ...change });
  const isEstimate = async () => (await db.orderItem.findFirstOrThrow()).priceIsEstimate;

  it('are marked, and exact ones are not', async () => {
    await intake.upsert(priced(true));
    expect(await isEstimate()).toBe(true);
    await intake.upsert(shopee({ externalOrderId: 'S-2' }));
    expect(await db.orderItem.count({ where: { priceIsEstimate: false } })).toBe(1);
  });

  it('are settled by the paid version, and are never a changed order', async () => {
    await intake.upsert(priced(true, UNPAID));
    await intake.upsert(priced(false));
    expect(await isEstimate()).toBe(false);
    expect((await counts()).purchases).toBe(2);
    await intake.upsert(priced(true));
    expect((await onlyOrder()).attentionReason).toBeNull();
  });
});
