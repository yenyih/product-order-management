import { money, toText } from '@esim/domain';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../src/db/prisma.service.js';
import { FinanceService } from '../src/finance/finance.service.js';
import type { Channel, Prisma } from '../src/generated/prisma/client.js';
import { type GroupBy, ReportsService } from '../src/reports/reports.service.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { createOrder, createProduct, createPurchase } from './helpers/factories.js';
import { plainProfitReport } from './helpers/plain-profit-report.js';
import { seeded } from './helpers/random.js';
import { signIn, type Staff } from './helpers/staff.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

let testApp: TestApp;
let db: PrismaService;
let worker: TestWorker;
let staff: Staff;
/** Both cost USD 2.88, and sell at MYR 17.28. */
let china: { id: string; productCode: string; destinationId: string };
let japan: typeof china;

beforeAll(async () => {
  testApp = await startTestApp();
  db = testApp.db;
  worker = await startTestWorker();
  staff = await signIn(testApp.app, db, 'FINANCE');
  china = await createProduct(db, { raw: { productName: 'China 1GB/Day 4 Days' } });
  const { id: destinationId } = await db.destination.create({
    data: { code: 'JP', name: 'Japan', countryCodes: ['JP'] },
  });
  japan = await createProduct(db, { destinationId, raw: { productName: 'Japan 1GB/Day 4 Days' } });
});

afterAll(async () => {
  await worker?.close();
  await testApp?.close();
});

beforeEach(async () => {
  await db.$executeRaw`TRUNCATE "Order", "OutboxEvent", "ChannelConfig" CASCADE`;
  await db.channelConfig.createMany({
    data: (['WEBSITE', 'SHOPEE', 'LAZADA'] as const).map((channel) => ({
      channel,
      maxTiers: 2,
      estimatedFeePct: channel === 'WEBSITE' ? '0' : '10',
    })),
  });
});

afterEach(() => vi.restoreAllMocks());

const DAY = '2026-03-10';
const at = (day: string) => new Date(`${day}T04:00:00Z`);

/**
 * A paid and delivered order, with its profit calculated. On the website it is FINAL with 17.28
 * earned, 11.52 cost and 5.76 profit per unit. On Shopee it is an estimate: 15.55, and 4.03.
 */
async function sell({
  quantity = 1,
  channel = 'WEBSITE' as Channel,
  productId = china.id,
  day = DAY,
  ...data
}: Partial<Prisma.OrderUncheckedCreateInput> & {
  quantity?: number;
  productId?: string;
  day?: string;
} = {}) {
  const order = await createOrder(db, {
    quantity,
    productId,
    channel,
    orderedAt: at(day),
    paidAt: at(day),
    ...data,
  });
  await db.esimUnit.updateMany({
    where: { orderItemId: order.item.id },
    data: { status: 'DELIVERED' },
  });
  await Promise.all(order.units.map(({ id }) => createPurchase(db, id, { status: 'SUCCEEDED' })));
  await recompute(order);
  return order;
}

const recompute = (...orders: { id: string }[]) =>
  worker.app.get(FinanceService).recompute(orders.map(({ id }) => id));

/** Another item of the order, of one unit that is delivered. */
async function addItem(
  order: Awaited<ReturnType<typeof sell>>,
  productId: string | null,
  line = '2',
) {
  const item = await db.orderItem.create({
    data: {
      orderId: order.id,
      externalLineId: line,
      sku: 'OTHER',
      productId,
      titleSnapshot: 'Other',
      unitPriceMyr: '17.28',
      quantity: 1,
    },
  });
  if (productId) {
    const unit = await db.esimUnit.create({
      data: { orderItemId: item.id, unitIndex: 1, status: 'DELIVERED' },
    });
    await createPurchase(db, unit.id, { status: 'SUCCEEDED' });
  }
  await recompute(order);
}

let lastKey = 0;
/** The buyer got the money for one unit back, and the provider credited nothing. */
async function refund(order: Awaited<ReturnType<typeof sell>>, unit = 0) {
  const refunded = await db.refund.create({
    data: {
      orderId: order.id,
      channel: order.channel,
      ...(order.channel === 'WEBSITE'
        ? { requestKey: `KEY-${++lastKey}` }
        : { externalRefundId: `R${++lastKey}` }),
      status: 'CLOSED',
      reason: 'test',
      buyerRefundedAt: new Date(),
    },
  });
  await db.refundLine.create({
    data: {
      refundId: refunded.id,
      orderId: order.id,
      orderItemId: order.item.id,
      unitId: order.units[unit]!.id,
      buyerRefundMyr: '17.28',
      providerCreditUsd: '0',
      creditStatus: 'RECORDED',
      creditRecordedById: staff.user.id,
      appliedAt: new Date(),
    },
  });
  await db.esimUnit.update({ where: { id: order.units[unit]!.id }, data: { status: 'REFUNDED' } });
  await recompute(order);
}

const REPORTS = ['profit', 'refund-rate', 'best-sellers'] as const;
type Report = (typeof REPORTS)[number];

const get = (report: Report, query: object = {}) =>
  staff.get(`/admin/reports/${report}`, { from: DAY, to: DAY, ...query });

async function read(report: Report, query: object = {}) {
  const { status, body } = await get(report, query);
  expect(status, JSON.stringify(body)).toBe(200);
  return body;
}

const NOTHING = {
  orders: 0,
  unitsSold: 0,
  earnedMyr: '0.00',
  costMyr: '0.00',
  providerCreditMyr: '0.00',
  buyerRefundMyr: '0.00',
  profitMyr: '0.00',
};
const prefixed = (prefix: string, figures: object) =>
  Object.fromEntries(
    Object.entries(figures).map(([name, value]) => [
      prefix + name[0]!.toUpperCase() + name.slice(1),
      value,
    ]),
  );
/** A row of the profit report whose figures are all estimated, or all final. */
const only = (state: 'estimated' | 'final', figures: typeof NOTHING) => ({
  ...figures,
  ...prefixed('estimated', state === 'estimated' ? figures : NOTHING),
  ...prefixed('final', state === 'final' ? figures : NOTHING),
});
const ONE_WEBSITE_UNIT = {
  ...NOTHING,
  orders: 1,
  unitsSold: 1,
  earnedMyr: '17.28',
  costMyr: '11.52',
  profitMyr: '5.76',
};

describe('the days of the reports', () => {
  it('are Malaysian ones', async () => {
    await sell({ orderedAt: new Date('2026-01-01T17:00:00Z') });
    const { rows } = await read('profit', { from: '2026-01-01', to: '2026-01-02' });
    expect(rows.map((row: { key: string; orders: number }) => [row.key, row.orders])).toEqual([
      ['2026-01-01', 0],
      ['2026-01-02', 1],
    ]);
  });

  it('include both ends, from the first moment to the last', async () => {
    await sell({ orderedAt: new Date('2026-03-09T16:00:00Z') });
    await sell({ orderedAt: new Date('2026-03-10T15:59:59.999Z') });
    await sell({ orderedAt: new Date('2026-03-09T15:59:59.999Z') });
    await sell({ orderedAt: new Date('2026-03-10T16:00:00Z') });
    expect((await read('profit')).totals.orders).toBe(2);
  });

  it('all have a row, also the empty ones', async () => {
    await sell({ day: '2026-02-28' });
    const { rows } = await read('profit', { from: '2026-02-27', to: '2026-03-02' });
    expect(rows).toEqual(
      ['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02'].map((day) => ({
        key: day,
        name: day,
        ...only('final', day === '2026-02-28' ? ONE_WEBSITE_UNIT : NOTHING),
      })),
    );
    const rates = await read('refund-rate', { from: '2026-02-27', to: '2026-02-28' });
    expect(rates.rows.map((row: { refundRate: string | null }) => row.refundRate)).toEqual([
      null,
      '0.00',
    ]);
  });
});

describe('the profit report', () => {
  it('keeps estimated and final apart, and adds them up', async () => {
    await sell();
    await sell({ channel: 'SHOPEE', quantity: 2 });
    const { from, to, groupBy, rows, totals } = await read('profit', { groupBy: 'channel' });
    expect([from, to, groupBy]).toEqual([DAY, DAY, 'channel']);
    const shopee = {
      ...NOTHING,
      orders: 1,
      unitsSold: 2,
      earnedMyr: '31.10',
      costMyr: '23.04',
      profitMyr: '8.06',
    };
    expect(rows).toEqual([
      { key: 'WEBSITE', name: 'WEBSITE', ...only('final', ONE_WEBSITE_UNIT) },
      { key: 'SHOPEE', name: 'SHOPEE', ...only('estimated', shopee) },
    ]);
    expect(totals).toEqual({
      orders: 2,
      unitsSold: 3,
      earnedMyr: '48.38',
      costMyr: '34.56',
      providerCreditMyr: '0.00',
      buyerRefundMyr: '0.00',
      profitMyr: '13.82',
      ...prefixed('estimated', shopee),
      ...prefixed('final', ONE_WEBSITE_UNIT),
    });
  });

  it('splits an order over two countries, and counts it once in the totals', async () => {
    const order = await sell();
    await addItem(order, japan.id);
    const { rows, totals } = await read('profit', { groupBy: 'destination' });
    expect(rows).toEqual([
      { key: china.destinationId, name: 'China', ...only('final', ONE_WEBSITE_UNIT) },
      { key: japan.destinationId, name: 'Japan', ...only('final', ONE_WEBSITE_UNIT) },
    ]);
    expect(totals).toMatchObject({ orders: 1, unitsSold: 2, profitMyr: '11.52', finalOrders: 1 });
    const one = await read('profit', { destination: japan.destinationId });
    expect(one.totals).toMatchObject({ orders: 1, unitsSold: 1, profitMyr: '5.76' });
  });

  it('puts items without a destination in a group of their own', async () => {
    const order = await sell();
    await addItem(order, null);
    const { rows, totals } = await read('profit', { groupBy: 'destination' });
    expect(rows.map((row: Record<string, unknown>) => [row.key, row.name, row.profitMyr])).toEqual([
      [china.destinationId, 'China', '5.76'],
      [null, 'Unknown', '17.28'],
    ]);
    expect(totals).toMatchObject({ orders: 1, unitsSold: 2, estimatedOrders: 1, finalOrders: 0 });
  });

  it('filters by channel', async () => {
    await sell();
    await sell({ channel: 'SHOPEE' });
    const { rows, totals } = await read('profit', { channel: 'SHOPEE' });
    expect(totals).toMatchObject({ orders: 1, profitMyr: '4.03', finalOrders: 0 });
    expect(rows).toHaveLength(1);
    expect((await read('profit', { channel: 'LAZADA' })).totals).toEqual(only('final', NOTHING));
  });

  it('equals the sum of the order details, also after a refund changed one', async () => {
    const orders = [await sell({ quantity: 2 }), await sell({ channel: 'SHOPEE', quantity: 3 })];
    const sumOfDetails = async () => {
      const details = await Promise.all(orders.map(({ id }) => staff.get(`/admin/orders/${id}`)));
      return toText(
        details.reduce((sum, { body }) => sum.plus(money(body.finance.profitMyr)), money('0')),
      );
    };
    const before = (await read('profit')).totals.profitMyr;
    expect(before).toBe(await sumOfDetails());
    await refund(orders[1]!);
    const after = (await read('profit')).totals.profitMyr;
    expect(after).not.toBe(before);
    expect(after).toBe(await sumOfDetails());
  });

  it('shows a loss', async () => {
    const order = await sell();
    await refund(order);
    expect((await read('profit')).totals).toMatchObject({
      earnedMyr: '0.00',
      buyerRefundMyr: '17.28',
      profitMyr: '-11.52',
    });
  });
});

describe('the order counts of the profit report', () => {
  const cancel = async (order: Awaited<ReturnType<typeof sell>>, itemId?: string) => {
    const cancelledAt = new Date();
    if (itemId) await db.orderItem.update({ where: { id: itemId }, data: { cancelledAt } });
    else await db.order.update({ where: { id: order.id }, data: { cancelledAt } });
    await recompute(order);
  };
  const counts = ({ orders, estimatedOrders, finalOrders }: Record<string, number>) => [
    orders,
    estimatedOrders,
    finalOrders,
  ];

  it('leave out a cancelled order without money', async () => {
    await sell();
    await cancel(await sell({ channel: 'SHOPEE' }));
    const { rows, totals } = await read('profit', { groupBy: 'channel' });
    expect(counts(totals)).toEqual([1, 0, 1]);
    expect(rows.map(counts)).toEqual([
      [1, 0, 1],
      [0, 0, 0],
    ]);
  });

  it('leave out a cancelled order that was settled at -0.50, whose profit stays', async () => {
    const order = await sell({ channel: 'SHOPEE' });
    await db.esimPurchase.deleteMany({ where: { unitId: { in: order.units.map(({ id }) => id) } } });
    await cancel(order);
    // As a settlement that charged us for the cancellation leaves it.
    await db.orderItemFinance.updateMany({
      where: { orderId: order.id },
      data: { state: 'FINAL', earnedMyr: '-0.50', costMyr: '0', profitMyr: '-0.50' },
    });
    const { totals } = await read('profit');
    expect(counts(totals)).toEqual([0, 0, 0]);
    expect(totals).toMatchObject({
      unitsSold: 0,
      earnedMyr: '-0.50',
      profitMyr: '-0.50',
      finalProfitMyr: '-0.50',
    });
  });

  it('count an order only where something of it was sold', async () => {
    const order = await sell();
    await addItem(order, japan.id);
    const { id } = await db.orderItem.findFirstOrThrow({
      where: { orderId: order.id, productId: japan.id },
    });
    await cancel(order, id);
    const { rows, totals } = await read('profit', { groupBy: 'destination' });
    expect(rows.map((row: { name: string; orders: number }) => [row.name, row.orders])).toEqual([
      ['China', 1],
      ['Japan', 0],
    ]);
    expect(totals.orders).toBe(1);
  });

  it('add up: estimated and final are all', async () => {
    await sell();
    await sell({ channel: 'SHOPEE' });
    await cancel(await sell());
    await cancel(await sell({ channel: 'SHOPEE' }));
    const { totals } = await read('profit');
    expect(counts(totals)).toEqual([2, 1, 1]);
  });
});

describe('the figures of the profit report', () => {
  const LAST_DAY = 24;
  const dayOf = (index: number) => new Date(Date.UTC(2026, 2, 1 + index));
  const text = (sen: number) => (sen / 100).toFixed(2);

  /**
   * 300 orders with 1 to 4 items, over 25 days of which every fifth has none. Written directly, so
   * that there is also what our own calculation never leaves, such as an order that is partly final.
   */
  async function makeUp({ random, pick }: ReturnType<typeof seeded>) {
    const upTo = (max: number) => Math.floor(random() * (max + 1));
    const products = [china, japan, japan, null];
    const orders = Array.from({ length: 300 }, (_, index) => {
      const day = pick(Array.from({ length: LAST_DAY + 1 }, (_, each) => each).filter((each) => each % 5 !== 3));
      return {
        id: `0199a2aa-0000-7000-8000-${String(index).padStart(12, '0')}`,
        channel: pick(['WEBSITE', 'SHOPEE', 'LAZADA'] as const),
        externalOrderId: `MADE-${index}`,
        orderedAt: dayOf(day),
        usdMyrRate: '4',
        grossMyr: '69.12',
      };
    });
    const rows = orders.flatMap((order, index) => {
      const state = pick(['ESTIMATED', 'FINAL'] as const);
      const kind = pick(['sold', 'sold', 'sold', 'refunded', 'cancelled']);
      return Array.from({ length: 1 + upTo(3) }, (_, line) => {
        const product = pick(products);
        const unitsSold = kind === 'cancelled' || upTo(5) === 0 ? 0 : 1 + upTo(3);
        const earned = kind === 'sold' ? upTo(20_000) : -upTo(50);
        const cost = upTo(15_000);
        const credit = kind === 'refunded' ? upTo(cost) : 0;
        return {
          item: {
            id: `0199a2aa-0001-7000-8${line}00-${String(index).padStart(12, '0')}`,
            orderId: order.id,
            externalLineId: String(line),
            sku: 'MADE',
            productId: product?.id ?? null,
            titleSnapshot: 'Made up',
            unitPriceMyr: '17.28',
            quantity: 4,
          },
          finance: {
            orderDate: order.orderedAt,
            channel: order.channel,
            destinationId: product?.destinationId ?? null,
            earnedMyr: text(earned),
            costMyr: text(cost),
            providerCreditMyr: text(credit),
            buyerRefundMyr: text(kind === 'refunded' ? upTo(20_000) : 0),
            profitMyr: text(earned - cost + credit),
            state: index % 25 === 0 ? pick(['ESTIMATED', 'FINAL'] as const) : state,
            unitsSold,
            unitsRefunded: kind === 'refunded' ? upTo(unitsSold) : 0,
          },
        };
      });
    });
    await db.order.createMany({ data: orders });
    await db.orderItem.createMany({ data: rows.map(({ item }) => item) });
    await db.orderItemFinance.createMany({
      data: rows.map(({ item, finance }) => ({
        ...finance,
        orderItemId: item.id,
        orderId: item.orderId,
        productId: item.productId,
      })),
    });
  }

  it('are those of counting each order by itself', async ({ onTestFailed }) => {
    await makeUp(seeded(onTestFailed));
    const reports = testApp.app.get(ReportsService);
    const day = (index: number) => dayOf(index).toISOString().slice(0, 10);
    const periods = [
      { from: day(0), to: day(LAST_DAY) },
      { from: day(1), to: day(4) },
      { from: day(3), to: day(3) },
      { from: '2025-01-01', to: '2025-01-03' },
    ];
    const cases = periods.flatMap((period) =>
      [undefined, 'WEBSITE', 'SHOPEE', 'LAZADA'].flatMap((channel) =>
        [undefined, china.destinationId, japan.destinationId].flatMap((destinationId) =>
          (['day', 'channel', 'destination'] as GroupBy[]).map((groupBy) => ({
            filters: { ...period, channel: channel as Channel | undefined, destinationId },
            groupBy,
          })),
        ),
      ),
    );
    /* eslint-disable no-await-in-loop -- Only a few reports may run at once. */
    for (const { filters, groupBy } of cases) {
      const wanted = await plainProfitReport(db, filters, groupBy);
      expect(await reports.profit(filters, groupBy), JSON.stringify({ filters, groupBy })).toEqual(wanted);
    }
    /* eslint-enable no-await-in-loop */
    // Or all of that would say little.
    const { rows, totals } = await reports.profit(periods[0]!, 'destination');
    expect(rows.map(({ name }) => name)).toEqual(['China', 'Japan', 'Unknown']);
    const counted = rows.reduce((sum, row) => sum + Number(row.orders), 0);
    expect(counted).toBeGreaterThan(Number(totals.orders));
    expect(Number(totals.orders)).toBeGreaterThan(100);
  });
});

describe('the refund rate report', () => {
  it('filters by channel and destination', async () => {
    await refund(await sell({ quantity: 2 }));
    await sell({ channel: 'SHOPEE', quantity: 3 });
    await sell({ productId: japan.id, quantity: 4 });
    const units = async (query: object) => (await read('refund-rate', query)).totals.unitsSold;
    expect(await units({ channel: 'SHOPEE' })).toBe(3);
    expect(await units({ destination: japan.destinationId })).toBe(4);
    expect(await units({ channel: 'WEBSITE', destination: china.destinationId })).toBe(2);
  });

  it('is 25.00 for 1 of 4 units', async () => {
    await refund(await sell({ quantity: 4 }));
    const row = { unitsSold: 4, unitsRefunded: 1, refundRate: '25.00', buyerRefundMyr: '17.28' };
    expect(await read('refund-rate', { groupBy: 'channel' })).toEqual({
      from: DAY,
      to: DAY,
      groupBy: 'channel',
      rows: [{ key: 'WEBSITE', name: 'WEBSITE', ...row }],
      totals: row,
    });
  });

  it('rounds half up, and weighs by units in the totals', async () => {
    await refund(await sell({ quantity: 32 }));
    await sell({ channel: 'SHOPEE', quantity: 8 });
    const { rows, totals } = await read('refund-rate', { groupBy: 'channel' });
    expect(rows.map((row: { refundRate: string }) => row.refundRate)).toEqual(['3.13', '0.00']);
    expect(totals.refundRate).toBe('2.50');
  });

  it('is null without units sold', async () => {
    const { rows, totals } = await read('refund-rate');
    const nothing = { unitsSold: 0, unitsRefunded: 0, refundRate: null, buyerRefundMyr: '0.00' };
    expect(rows).toEqual([{ key: DAY, name: DAY, ...nothing }]);
    expect(totals).toEqual(nothing);
  });
});

describe('the best sellers report', () => {
  const codes = (rows: { productCode: string }[]) => rows.map((row) => row.productCode);

  it('ranks by units or by profit, with totals over all products', async () => {
    await sell({ channel: 'SHOPEE', quantity: 3 });
    await refund(await sell({ productId: japan.id, quantity: 2 }));
    await sell({ productId: japan.id });

    const byUnits = await read('best-sellers');
    expect(byUnits).toEqual({
      from: DAY,
      to: DAY,
      sort: 'units',
      limit: 20,
      rows: [
        {
          productCode: china.productCode,
          name: 'China 1GB/Day 4 Days',
          destination: 'China',
          unitsSold: 3,
          unitsRefunded: 0,
          profitMyr: '12.10',
          estimatedProfitMyr: '12.10',
        },
        {
          productCode: japan.productCode,
          name: 'Japan 1GB/Day 4 Days',
          destination: 'Japan',
          unitsSold: 3,
          unitsRefunded: 1,
          profitMyr: '0.00',
          estimatedProfitMyr: '0.00',
        },
      ],
      unknownProduct: null,
      totals: { unitsSold: 6, unitsRefunded: 1, profitMyr: '12.10', estimatedProfitMyr: '12.10' },
    });
    await sell({ productId: japan.id, quantity: 2 });
    expect(codes((await read('best-sellers')).rows)).toEqual([japan.productCode, china.productCode]);
    const byProfit = await read('best-sellers', { sort: 'profit' });
    expect(codes(byProfit.rows)).toEqual([china.productCode, japan.productCode]);
    const first = await read('best-sellers', { limit: 1 });
    expect(codes(first.rows)).toEqual([japan.productCode]);
    expect(first.totals).toEqual(byProfit.totals);
  });

  it('filters by channel and destination', async () => {
    await sell({ quantity: 2 });
    await sell({ channel: 'SHOPEE', quantity: 3 });
    await sell({ productId: japan.id, quantity: 4 });
    const found = async (query: object) => {
      const { rows, totals } = await read('best-sellers', query);
      return [codes(rows), totals.unitsSold];
    };
    expect(await found({ channel: 'SHOPEE' })).toEqual([[china.productCode], 3]);
    expect(await found({ destination: japan.destinationId })).toEqual([[japan.productCode], 4]);
  });

  it('breaks a tie by product code', async () => {
    await sell({ productId: japan.id });
    await sell();
    expect(codes((await read('best-sellers')).rows)).toEqual(
      [china.productCode, japan.productCode].sort(),
    );
  });

  it('keeps items without a product out of the ranking', async () => {
    const order = await sell();
    await addItem(order, null);
    const { rows, unknownProduct, totals } = await read('best-sellers', { limit: 1 });
    expect(codes(rows)).toEqual([china.productCode]);
    expect(unknownProduct).toEqual({
      productCode: null,
      name: 'Unknown',
      destination: 'Unknown',
      unitsSold: 1,
      unitsRefunded: 0,
      profitMyr: '17.28',
      estimatedProfitMyr: '17.28',
    });
    expect(totals).toMatchObject({ unitsSold: 2, profitMyr: '23.04' });
  });

  it('is empty for a period without sales', async () => {
    expect(await read('best-sellers')).toMatchObject({
      rows: [],
      unknownProduct: null,
      totals: { unitsSold: 0, profitMyr: '0.00' },
    });
  });
});

describe('what a report asks the database', () => {
  it.each(REPORTS)('%s: one statement, read-only and with 30 s', async (report) => {
    await sell();
    const spy = vi.spyOn(pg.Client.prototype, 'query');
    await read(report, report === 'best-sellers' ? {} : { groupBy: 'destination' });
    const sent = spy.mock.calls.map(([query]) =>
      typeof query === 'string' ? query : (query as unknown as { text: string }).text,
    );
    const reading = sent.findIndex((sql) => sql.includes('"OrderItemFinance"'));
    expect(sent.filter((sql) => sql.includes('"OrderItemFinance"'))).toHaveLength(1);
    expect(sent.slice(0, reading)).toEqual(
      expect.arrayContaining(['SET TRANSACTION READ ONLY', 'SET LOCAL statement_timeout = 30000']),
    );
    expect(sent[reading + 1]).toBe('COMMIT');
  });
});

describe('many reports at once', () => {
  it('wait for each other, leave connections for everyone else, and are refused if too many', async () => {
    await sell();
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query('BEGIN; LOCK TABLE "OrderItemFinance" IN ACCESS EXCLUSIVE MODE');
      const running = Array.from({ length: 12 }, (_, index) =>
        get(REPORTS[index % REPORTS.length]!, {}).then((reply) => reply),
      );
      const refused = await Promise.race(running);
      expect(refused).toMatchObject({ status: 503, body: { code: 'BUSY' } });
      expect(refused.body.message).toMatch(/reports/);
      expect(refused.headers['retry-after']).toBe('5');
      const { rows } = await client.query<{ count: number }>(
        `SELECT count(*)::int FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      expect(rows[0]!.count).toBeLessThanOrEqual(3);
      // The pool has 10 connections, and all others would wait for one.
      const others = await Promise.all(Array.from({ length: 5 }, () => staff.get('/admin/orders')));
      expect(others.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200]);
      await client.query('ROLLBACK');
      const statuses = (await Promise.all(running)).map(({ status }) => status);
      expect(statuses.filter((status) => status === 200)).toHaveLength(9);
      expect(statuses.filter((status) => status === 503)).toHaveLength(3);
    } finally {
      await client.end();
    }
    // Every place is free again.
    const again = await Promise.all(Array.from({ length: 9 }, () => get('profit', {})));
    expect(new Set(again.map(({ status }) => status))).toEqual(new Set([200]));
  });
});

describe('what the reports take', () => {
  it.each(REPORTS)('%s: at most 366 days, from before to', async (report) => {
    await read(report, { from: '2024-01-01', to: '2024-12-31' });
    const tooLong = await get(report, { from: '2026-01-01', to: '2027-01-02' });
    expect([tooLong.status, tooLong.body.code]).toEqual([400, 'INVALID_INPUT']);
    expect((await get(report, { from: DAY, to: '2026-03-09' })).status).toBe(400);
  });

  it.each(['2026-02-30', '2026-3-1', '1999-01-01', 'yesterday'])(
    'says only that %s is not a date, not that the period is too long',
    async (from) => {
      const { body } = await get('profit', { from });
      expect(body.details.map(({ path }: { path: string }) => path)).toContain('from');
      expect(body.details.map(({ path }: { path: string }) => path)).not.toContain('to');
    },
  );

  it.each([
    { from: undefined },
    { to: undefined },
    { from: '2026-02-30' },
    { from: '2026-3-1' },
    { from: '2026-03-10T00:00:00Z' },
    { channel: 'EBAY' },
    { destination: 'CN' },
    { format: 'xlsx' },
    { other: 'x' },
    { from: [DAY, DAY] },
  ])('refuses %j', async (query) => {
    const statuses = await Promise.all(REPORTS.map(async (report) => (await get(report, query)).status));
    expect(statuses).toEqual([400, 400, 400]);
  });

  it.each([
    ['profit', { groupBy: 'product' }],
    ['profit', { groupBy: '"orderId"; DROP TABLE "Order"' }],
    ['profit', { sort: 'units' }],
    ['refund-rate', { limit: 5 }],
    ['best-sellers', { groupBy: 'day' }],
    ['best-sellers', { sort: 'name' }],
    ['best-sellers', { limit: 0 }],
    ['best-sellers', { limit: 101 }],
  ] as const)('%s refuses %j', async (report, query) => {
    expect((await get(report, query)).status).toBe(400);
  });

  it.each(REPORTS)('%s: only from who may see profit', async (report) => {
    const path = `/admin/reports/${report}`;
    const query = { from: DAY, to: DAY };
    const statusFor = async (role: 'ADMIN' | 'OPERATIONS') =>
      (await (await signIn(testApp.app, db, role)).get(path, query)).status;
    expect(await statusFor('ADMIN')).toBe(200);
    expect(await statusFor('OPERATIONS')).toBe(403);
    const csv = await (await signIn(testApp.app, db, 'OPERATIONS')).get(path, { ...query, format: 'csv' });
    expect(csv.status).toBe(403);
  });
});

describe('a report as CSV', () => {
  async function csv(report: Report, query: object = {}) {
    const response = await get(report, { ...query, format: 'csv' });
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.headers['content-disposition']).toBe(
      `attachment; filename="${report}-${DAY}-to-${DAY}.csv"`,
    );
    expect(response.text.startsWith('\uFEFF')).toBe(true);
    return response.text.slice(1).split('\r\n');
  }

  it.each(['profit', 'refund-rate'] as const)('%s: has the rows of the JSON and totals', async (report) => {
    await refund(await sell({ quantity: 2 }));
    await sell({ channel: 'SHOPEE' });
    const { rows, totals } = await read(report, { groupBy: 'channel' });
    const columns = Object.keys(rows[0]);
    const line = (row: Record<string, unknown>) => columns.map((name) => row[name] ?? '').join(',');
    expect(await csv(report, { groupBy: 'channel' })).toEqual([
      columns.join(','),
      ...rows.map(line),
      line({ name: 'Total', ...totals }),
      '',
    ]);
  });

  it('keeps a loss a number, and escapes names that a spreadsheet would run', async () => {
    // One after the other, so that their codes are in this order.
    const evil = await createProduct(db, { raw: { productName: '-cmd' } });
    const odd = await createProduct(db, { raw: { productName: 'Big, "fast"\nplan' } });
    const order = await sell({ productId: evil.id, quantity: 2 });
    await refund(order, 0);
    await refund(order, 1);
    await sell({ productId: odd.id });
    await addItem(await sell({ productId: odd.id }), null);
    expect(await csv('best-sellers')).toEqual([
      'productCode,name,destination,unitsSold,unitsRefunded,profitMyr,estimatedProfitMyr',
      `${evil.productCode},'-cmd,China,2,2,-23.04,0.00`,
      `${odd.productCode},"Big, ""fast""\nplan",China,2,0,11.52,5.76`,
      ',Unknown,Unknown,1,0,17.28,17.28',
      ',Total,,5,2,5.76,23.04',
      '',
    ]);
  });
});
