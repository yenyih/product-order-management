import { readFile } from 'node:fs/promises';
import { money, toText } from '@esim/domain';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../src/db/prisma.service.js';
import { lockOrders } from '../src/db/bulk.js';
import { FinanceService } from '../src/finance/finance.service.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { endedUnitFact } from '../src/fulfilment/purchase-attention.js';
import type { Channel, Prisma, Role } from '../src/generated/prisma/client.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { createOrder, createProduct, createPurchase } from './helpers/factories.js';
import { createUser, signIn } from './helpers/staff.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

let testApp: TestApp;
let db: PrismaService;
let worker: TestWorker;
let staffId: string;
/** Costs USD 2.88, and sells at MYR 17.28. */
let productId: string;

beforeAll(async () => {
  testApp = await startTestApp();
  db = testApp.db;
  worker = await startTestWorker();
  staffId = (await createUser(db, 'FINANCE')).id;
  productId = (await createProduct(db)).id;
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

const finance = () => worker.app.get(FinanceService);

type UnitData = Partial<Prisma.EsimUnitUncheckedCreateInput>;
type PurchaseData = Partial<Prisma.EsimPurchaseUncheckedCreateInput>;
interface Sold {
  id: string;
  channel: Channel;
  item: { id: string };
  units: { id: string }[];
}

/** A paid order whose units are delivered, unless told otherwise. */
async function sell(
  {
    quantity = 1,
    unit = {},
    purchase = {},
    ...data
  }: {
    quantity?: number;
    unit?: UnitData;
    /** Null for none. */
    purchase?: PurchaseData | null;
  } & Partial<Prisma.OrderUncheckedCreateInput> = {},
): Promise<Sold> {
  const order = await createOrder(db, { quantity, productId, paidAt: new Date(), ...data });
  await setUnits(order, unit, purchase);
  return order;
}
async function setUnits(
  { item, units }: Pick<Sold, 'item' | 'units'>,
  unit: UnitData,
  purchase: PurchaseData | null,
) {
  await db.esimUnit.updateMany({
    where: { orderItemId: item.id },
    data: { status: 'DELIVERED', ...unit },
  });
  if (!purchase) return;
  await Promise.all(units.map(({ id }) => createPurchase(db, id, { status: 'SUCCEEDED', ...purchase })));
}
/** Another item of the same order, delivered too. */
async function addItem(order: Sold, unitPriceMyr = '17.28', line = '2'): Promise<Sold> {
  const item = await db.orderItem.create({
    data: {
      orderId: order.id,
      externalLineId: line,
      sku: 'OTHER',
      productId,
      titleSnapshot: 'Other',
      unitPriceMyr,
      quantity: 1,
    },
  });
  const units = [await db.esimUnit.create({ data: { orderItemId: item.id, unitIndex: 1 } })];
  await setUnits({ item, units }, {}, {});
  return { ...order, item, units };
}

let lastKey = 0;
/** A refund of one unit that is done, unless told otherwise. */
async function refund(
  order: Sold,
  {
    unit = 0,
    line = {},
    ...data
  }: { unit?: number; line?: Partial<Prisma.RefundLineUncheckedCreateInput> } & Partial<Prisma.RefundUncheckedCreateInput> = {},
) {
  const { id, channel, item, units } = order;
  const status = data.status ?? 'CLOSED';
  const { id: refundId } = await db.refund.create({
    data: {
      orderId: id,
      channel,
      ...(channel === 'WEBSITE'
        ? { requestKey: `KEY-${++lastKey}` }
        : { externalRefundId: `R${++lastKey}` }),
      status,
      reason: 'test',
      ...(status === 'CLOSED' || status === 'BUYER_REFUNDED' ? { buyerRefundedAt: new Date() } : {}),
      ...data,
    },
  });
  const isApplied = status !== 'REQUESTED' && status !== 'REJECTED';
  return db.refundLine.create({
    data: {
      refundId,
      orderId: id,
      orderItemId: item.id,
      unitId: units[unit]!.id,
      buyerRefundMyr: '17.28',
      creditStatus: 'NOT_NEEDED',
      ...(isApplied && line.unitId !== null && { appliedAt: new Date() }),
      ...line,
    },
  });
}
const recorded = (providerCreditUsd: string) =>
  ({ providerCreditUsd, creditStatus: 'RECORDED', creditRecordedById: staffId }) as const;

/** What the marketplace says, by the item that each amount names. */
async function settle(
  { id, channel }: Sold,
  amounts: string | [itemId: string | null, amountMyr: string][],
  data: Partial<Prisma.OrderSettlementUncheckedCreateInput> = {},
) {
  const entries = typeof amounts === 'string' ? [[null, amounts] as const] : amounts;
  await db.orderSettlement.deleteMany({ where: { orderId: id } });
  await db.settlementEntry.deleteMany({ where: { orderId: id } });
  await db.orderSettlement.create({
    data: { orderId: id, isFinal: true, readAt: new Date(), ...data },
  });
  await db.settlementEntry.createMany({
    data: entries.map(([orderItemId, amountMyr], index) => ({
      orderId: id,
      orderItemId,
      amountMyr,
      source: channel as 'SHOPEE',
      externalId: `${id}-${index}`,
      type: 'test',
      occurredAt: new Date(),
    })),
  });
}

/** What is saved per item, by line. */
async function rowsOf({ id }: { id: string }) {
  const rows = await db.orderItemFinance.findMany({
    where: { orderId: id },
    orderBy: { orderItem: { externalLineId: 'asc' } },
  });
  return rows.map((row) => ({
    earned: row.earnedMyr.toFixed(2),
    cost: row.costMyr.toFixed(2),
    credit: row.providerCreditMyr.toFixed(2),
    refund: row.buyerRefundMyr.toFixed(2),
    profit: row.profitMyr.toFixed(2),
    state: row.state,
    open: row.openReasons,
  }));
}
async function calculate(order: { id: string }) {
  await finance().recompute([order.id]);
  return rowsOf(order);
}

describe('the profit of an order', () => {
  it('is an estimate while the marketplace says nothing', async () => {
    const order = await sell({ orderedAt: new Date('2026-01-31T16:30:00Z') });
    expect(await calculate(order)).toEqual([
      {
        earned: '15.55',
        cost: '11.52',
        credit: '0.00',
        refund: '0.00',
        profit: '4.03',
        state: 'ESTIMATED',
        open: ['SETTLEMENT_NOT_FINAL'],
      },
    ]);
    const { destinationId } = await db.providerProduct.findUniqueOrThrow({ where: { id: productId } });
    // In Malaysia it was February already.
    expect(await db.orderItemFinance.findFirst()).toMatchObject({
      orderDate: new Date('2026-02-01'),
      channel: 'SHOPEE',
      productId,
      destinationId,
      settlementReadAt: null,
    });
  });

  it('uses the final figure, and the credit that was recorded', async () => {
    const order = await sell({ unit: { status: 'REFUNDED' } });
    await refund(order, { line: recorded('1.00') });
    await settle(order, '0');
    expect(await calculate(order)).toMatchObject([
      { earned: '0.00', credit: '4.00', refund: '17.28', profit: '-7.52', state: 'FINAL', open: [] },
    ]);
    expect(await db.orderItemFinance.findFirst()).toMatchObject({
      feePct: null,
      settlementReadAt: expect.any(Date),
    });
  });

  it('subtracts a refund from an estimate only', async () => {
    const order = await sell({ quantity: 3 });
    await db.esimUnit.update({ where: { id: order.units[0]!.id }, data: { status: 'REFUNDED' } });
    await refund(order, { line: recorded('2.88') });
    expect(await calculate(order)).toMatchObject([{ profit: '6.34', state: 'ESTIMATED' }]);
    await settle(order, '30.00');
    expect(await calculate(order)).toMatchObject([
      { earned: '30.00', refund: '17.28', profit: '6.96', state: 'FINAL' },
    ]);
  });

  it('subtracts refunds from what the website earned', async () => {
    const order = await sell({ channel: 'WEBSITE', quantity: 2 });
    await refund(order, { line: recorded('2.88') });
    expect(await calculate(order)).toMatchObject([
      { earned: '17.28', cost: '23.04', credit: '11.52', profit: '5.76', state: 'FINAL' },
    ]);
  });

  it('splits a figure between two items, of which one is refunded', async () => {
    const order = await sell();
    const second = await addItem(order, '30.00');
    await refund(second, { line: { buyerRefundMyr: '30.00' } });
    await settle(order, '15.55');
    expect(await calculate(order)).toMatchObject([
      { earned: '15.55', profit: '4.03' },
      { earned: '0.00', profit: '-11.52' },
    ]);
  });

  it('gives items what names them, and splits the rest', async () => {
    const order = await sell({ channel: 'LAZADA' });
    const second = await addItem(order);
    const amounts: [string | null, string][] = [
      [order.item.id, '17.28'],
      [order.item.id, '-1.73'],
      [second.item.id, '-5.00'],
      [null, '-0.33'],
    ];
    await settle(order, amounts);
    const rows = await calculate(order);
    expect(rows.map(({ earned }) => earned)).toEqual(['15.39', '-5.17']);
    expect(rows.map(({ state }) => state)).toEqual(['FINAL', 'FINAL']);
  });

  it('is not paid, so has no profit, and loses one that no longer applies', async () => {
    const order = await sell({ paidAt: null });
    expect(await calculate(order)).toEqual([]);
    await db.order.update({ where: { id: order.id }, data: { paidAt: new Date() } });
    expect(await calculate(order)).toHaveLength(1);
    await db.order.update({ where: { id: order.id }, data: { paidAt: null } });
    expect(await calculate(order)).toEqual([]);
  });

  it('follows a changed fee when it is calculated again', async () => {
    const order = await sell();
    await calculate(order);
    await db.channelConfig.update({ where: { channel: 'SHOPEE' }, data: { estimatedFeePct: '20' } });
    expect(await rowsOf(order)).toMatchObject([{ earned: '15.55' }]);
    expect(await calculate(order)).toMatchObject([{ earned: '13.82' }]);
    expect((await db.orderItemFinance.findFirstOrThrow()).feePct!.toString()).toBe('20');
  });

  it('is calculated by the worker', async () => {
    const order = await sell();
    await db.outboxEvent.create({ data: { type: 'finance.stale', entityId: order.id } });
    await worker.runAllJobs();
    expect(await rowsOf(order)).toMatchObject([{ profit: '4.03' }]);
  });
});

describe('units that are off', () => {
  it('never earned anything if they were cancelled before we bought', async () => {
    const order = await sell({
      cancelledAt: new Date(),
      unit: { status: 'CANCELLED' },
      purchase: { status: 'CANCELLED' },
    });
    const nothing = { earned: '0.00', cost: '0.00', refund: '0.00', profit: '0.00' };
    expect(await calculate(order)).toMatchObject([{ ...nothing, state: 'ESTIMATED' }]);
    await settle(order, '0');
    expect(await calculate(order)).toMatchObject([{ ...nothing, state: 'FINAL' }]);
  });

  it('leave only the other item, if one was cancelled', async () => {
    const order = await sell({ channel: 'WEBSITE' });
    const second = await addItem(order);
    await db.orderItem.update({ where: { id: second.item.id }, data: { cancelledAt: new Date() } });
    await db.esimUnit.update({ where: { id: second.units[0]!.id }, data: { status: 'CANCELLED' } });
    await db.esimPurchase.updateMany({
      where: { unitId: second.units[0]!.id },
      data: { status: 'CANCELLED' },
    });
    expect(await calculate(order)).toMatchObject([
      { earned: '17.28', profit: '5.76', state: 'FINAL' },
      { earned: '0.00', profit: '0.00', state: 'FINAL' },
    ]);
  });

  it('count as sold if a refund covers them', async () => {
    const order = await sell({
      channel: 'WEBSITE',
      quantity: 3,
      cancelledAt: new Date(),
      unit: { status: 'CANCELLED' },
      purchase: null,
    });
    await db.esimUnit.update({ where: { id: order.units[0]!.id }, data: { status: 'REFUNDED' } });
    await createPurchase(db, order.units[0]!.id, { status: 'SUCCEEDED' });
    await refund(order, { line: { ...recorded('0'), buyerRefundMyr: '10.00' } });
    expect(await calculate(order)).toMatchObject([
      { earned: '7.28', cost: '11.52', refund: '10.00', profit: '-4.24', state: 'FINAL' },
    ]);
  });

  it('keep their price if staff closed them without buying', async () => {
    const order = await sell({ channel: 'WEBSITE', unit: { status: 'CANCELLED' }, purchase: null });
    expect(await calculate(order)).toMatchObject([
      { earned: '17.28', cost: '0.00', profit: '17.28', state: 'FINAL' },
    ]);
  });
});

describe('what eSIMs cost', () => {
  const costOf = async (order: Sold) => (await calculate(order))[0]!.cost;

  it('is counted for each that the provider sold us, and not for the others', async () => {
    const order = await sell({ channel: 'WEBSITE' });
    const [unit] = order.units;
    await createPurchase(db, unit!.id, { attemptNo: 2, status: 'SURPLUS', costUsd: '3.00' });
    await createPurchase(db, unit!.id, { attemptNo: 3, status: 'FAILED', costUsd: '5.00' });
    await createPurchase(db, unit!.id, { attemptNo: 4, status: 'CANCELLED', costUsd: '5.00' });
    expect(await costOf(order)).toBe('23.52');
    await createPurchase(db, unit!.id, {
      attemptNo: 5,
      status: 'FAILED',
      boughtLateAt: new Date(),
      costUsd: '1.00',
    });
    expect(await costOf(order)).toBe('27.52');
  });

  it.each(['CREATED', 'SUBMITTED'] as const)('is expected for a purchase that is %s', async (status) => {
    const order = await sell({ unit: { status: 'PENDING' }, purchase: { status } });
    expect(await costOf(order)).toBe('11.52');
  });

  it('is expected for units that wait without a purchase', async () => {
    const held = await sell({ unit: { status: 'PENDING', deliveryHold: true }, purchase: null });
    expect(await costOf(held)).toBe('11.52');
    const failed = await sell({ unit: { status: 'FAILED' }, purchase: { status: 'FAILED' } });
    expect(await costOf(failed)).toBe('11.52');
    // No one buys for these any more.
    await db.order.update({ where: { id: failed.id }, data: { cancelledAt: new Date() } });
    expect(await costOf(failed)).toBe('0.00');
  });

  it('is rounded once per item, and a full credit cancels it exactly', async () => {
    const order = await sell({
      channel: 'WEBSITE',
      quantity: 3,
      usdMyrRate: '4.123457',
      unit: { status: 'REFUNDED' },
      purchase: { costUsd: '1.11' },
    });
    await refund(order, { unit: 0, line: recorded('1.11') });
    await refund(order, { unit: 1, line: recorded('1.11') });
    await refund(order, { unit: 2, line: recorded('1.11') });
    expect(await calculate(order)).toMatchObject([
      { earned: '0.00', cost: '13.73', credit: '13.73', profit: '0.00' },
    ]);
  });

  it('comes back with the credit of a spare eSIM, which is on its purchase', async () => {
    const order = await sell({ channel: 'WEBSITE' });
    await createPurchase(db, order.units[0]!.id, {
      attemptNo: 2,
      status: 'SURPLUS',
      providerCreditUsd: '2.00',
      creditRecordedById: staffId,
    });
    expect(await calculate(order)).toMatchObject([
      { cost: '23.04', credit: '8.00', profit: '2.24', state: 'FINAL' },
    ]);
  });
});

describe('an order is not final', () => {
  const website = (data: Parameters<typeof sell>[0] = {}) => sell({ channel: 'WEBSITE', ...data });
  /** What is open, given that this alone keeps it from being final. */
  const openOf = async (order: Sold) => {
    const [row] = await calculate(order);
    expect(row!.state).toBe(row!.open.length === 0 ? 'FINAL' : 'ESTIMATED');
    return row!.open;
  };

  it('without a settlement, or one that is final', async () => {
    const order = await sell();
    const next = { nextReadAt: new Date() };
    expect(await openOf(order)).toEqual(['SETTLEMENT_NOT_FINAL']);
    await settle(order, '9.00', { isFinal: false, readAt: null, ...next });
    expect(await openOf(order)).toEqual(['SETTLEMENT_NOT_FINAL']);
    await settle(order, '9.00', { isFinal: false, ...next });
    expect(await openOf(order)).toEqual(['SETTLEMENT_NOT_FINAL']);
    expect(await rowsOf(order)).toMatchObject([{ earned: '15.55' }]);
    const refundedAt = new Date(Date.now() - 13 * 24 * 60 * 60_000);
    await settle(order, '9.00', { isFinal: false, refundedAt, ...next });
    expect(await openOf(order)).toEqual(['SETTLEMENT_STALE']);
    // Read 14 days after the refund, and still not final.
    refundedAt.setDate(refundedAt.getDate() - 1);
    await settle(order, '9.00', { isFinal: false, refundedAt, ...next });
    expect(await openOf(order)).toEqual(['SETTLEMENT_NOT_FINAL']);
    await settle(order, '9.00', { isFinal: false });
    expect(await openOf(order)).toEqual(['SETTLEMENT_GIVEN_UP']);
    await settle(order, '9.00');
    expect(await openOf(order)).toEqual([]);
    expect(await rowsOf(order)).toMatchObject([{ earned: '9.00' }]);
  });

  it.each(['PENDING', 'PURCHASING', 'ISSUED', 'FAILED'] as const)('while a unit is %s', async (status) => {
    expect(await openOf(await website({ unit: { status } }))).toEqual(['UNIT_OPEN']);
  });

  it.each(['CREATED', 'SUBMITTED'] as const)('while a purchase is %s', async (status) => {
    const order = await website({ unit: { status: 'REFUNDED' }, purchase: { status } });
    expect(await openOf(order)).toEqual(['PURCHASE_OPEN']);
  });

  it('while a late sale has no outcome', async () => {
    const order = await website();
    const data = { attemptNo: 2, status: 'SURPLUS', boughtLateAt: new Date() } as const;
    await createPurchase(db, order.units[0]!.id, data);
    expect(await openOf(order)).toEqual(['PURCHASE_OPEN']);
  });

  it('with an unknown item, unless that is cancelled', async () => {
    const order = await website();
    const { id } = await db.orderItem.create({
      data: {
        orderId: order.id,
        externalLineId: '2',
        sku: 'UNKNOWN',
        titleSnapshot: 'Unknown',
        unitPriceMyr: '5.00',
        quantity: 1,
      },
    });
    expect(await openOf(order)).toEqual(['UNKNOWN_ITEM']);
    expect(await rowsOf(order)).toMatchObject([{ earned: '17.28' }, { earned: '5.00', cost: '0.00' }]);
    await db.orderItem.update({ where: { id }, data: { cancelledAt: new Date() } });
    expect(await openOf(order)).toEqual([]);
  });

  it.each([
    ['REQUESTED', '17.28'],
    ['APPROVED', '0.00'],
  ] as const)('while a refund is %s', async (status, earned) => {
    const order = await website();
    await refund(order, { status });
    expect(await openOf(order)).toEqual(['REFUND_OPEN']);
    expect(await rowsOf(order)).toMatchObject([{ earned }]);
  });

  it('while no one knows which unit was refunded', async () => {
    const order = await website();
    await refund(order, { status: 'BUYER_REFUNDED', line: { unitId: null } });
    expect(await openOf(order)).toEqual(['REFUND_NEEDS_UNIT']);
  });

  it('while a credit of the provider is not recorded', async () => {
    const order = await website({ unit: { status: 'REFUNDED' } });
    const line = await refund(order, { status: 'BUYER_REFUNDED', line: { creditStatus: 'PENDING' } });
    expect(await openOf(order)).toEqual(['CREDIT_PENDING']);
    await db.refundLine.update({ where: { id: line.id }, data: recorded('0') });
    expect(await openOf(order)).toEqual([]);
  });

  it('is not held up by refunds that are off', async () => {
    const order = await website();
    await refund(order, { status: 'REJECTED', line: { active: false } });
    expect(await openOf(order)).toEqual([]);
    expect(await rowsOf(order)).toMatchObject([{ earned: '17.28', refund: '0.00' }]);
  });

  const flag = (orderId: string, code: string, facts: string, isSeen: boolean) =>
    db.attentionFact.create({
      data: {
        orderId,
        code,
        facts,
        ...(isSeen && { acknowledgedAt: new Date(), acknowledgedById: staffId }),
      },
    });

  it('while a second eSIM has no credit and nobody has acknowledged it', async () => {
    const order = await website();
    const { id } = await createPurchase(db, order.units[0]!.id, { attemptNo: 2, status: 'SURPLUS' });
    expect(await openOf(order)).toEqual(['SPARE_ESIM']);
    await flag(order.id, 'SURPLUS_ESIM', 'first', true);
    expect(await openOf(order)).toEqual([]);
    // Another one came since.
    await flag(order.id, 'SURPLUS_ESIM', 'second', false);
    expect(await openOf(order)).toEqual(['SPARE_ESIM']);
    const credit = { providerCreditUsd: '0', creditRecordedById: staffId };
    await db.esimPurchase.update({ where: { id }, data: credit });
    expect(await openOf(order)).toEqual([]);
  });

  it('while an eSIM for an ended unit has no credit, and only another one was acknowledged', async () => {
    const order = await website({ quantity: 2, unit: { status: 'CANCELLED' } });
    const [first, second] = await db.esimPurchase.findMany();
    expect(await openOf(order)).toEqual(['SPARE_ESIM']);
    await flag(order.id, 'BOUGHT_FOR_ENDED_UNIT', endedUnitFact(first!).facts, true);
    expect(await openOf(order)).toEqual(['SPARE_ESIM']);
    await flag(order.id, 'BOUGHT_FOR_ENDED_UNIT', endedUnitFact(second!).facts, true);
    expect(await openOf(order)).toEqual([]);
  });
});

describe('the units that reports count', () => {
  const countsOf = async ({ id }: { id: string }) => {
    const rows = await db.orderItemFinance.findMany({
      where: { orderId: id },
      orderBy: { orderItem: { externalLineId: 'asc' } },
    });
    return rows.map(({ unitsSold, unitsRefunded }) => [unitsSold, unitsRefunded]);
  };

  /** One order for each way that a unit can count. */
  async function ordersOfAllKinds(): Promise<[name: string, Sold, counts: number[][]][]> {
    const plain = await sell({ quantity: 4 });
    await refund(plain);

    const open = await sell({ quantity: 6 });
    const statuses = ['REQUESTED', 'APPROVED', 'BUYER_REFUNDED', 'CLOSED', 'REJECTED'] as const;
    await Promise.all(
      statuses.map((status, unit) =>
        refund(open, { unit, status, line: { active: status !== 'REJECTED' } }),
      ),
    );
    await refund(open, { unit: 5, status: 'WITHDRAWN', line: { active: false, appliedAt: null } });

    const unnamed = await sell({ quantity: 2 });
    await refund(unnamed, { status: 'BUYER_REFUNDED', line: { unitId: null } });

    const neverBought = await sell({
      quantity: 3,
      cancelledAt: new Date(),
      unit: { status: 'CANCELLED' },
      purchase: null,
    });

    const paidBack = await sell({
      quantity: 3,
      cancelledAt: new Date(),
      unit: { status: 'CANCELLED' },
      purchase: null,
    });
    await refund(paidBack, { unit: 0 });
    await refund(paidBack, { unit: 1, status: 'REQUESTED' });

    const itemCancelled = await sell();
    const second = await addItem(itemCancelled);
    await db.orderItem.update({ where: { id: second.item.id }, data: { cancelledAt: new Date() } });

    // Staff closed it without buying, so that the buyer's money is still ours.
    const closed = await sell({ unit: { status: 'CANCELLED' }, purchase: null });

    const unknown = await sell();
    await db.orderItem.create({
      data: {
        orderId: unknown.id,
        externalLineId: '2',
        sku: 'UNKNOWN',
        titleSnapshot: 'Unknown',
        unitPriceMyr: '5.00',
        quantity: 3,
      },
    });

    return [
      ['one of four refunded', plain, [[4, 1]]],
      ['refunds of every status', open, [[6, 3]]],
      ['a refund without a unit', unnamed, [[2, 1]]],
      ['cancelled before we bought', neverBought, [[0, 0]]],
      ['cancelled, with refunds', paidBack, [[2, 1]]],
      ['one item cancelled', itemCancelled, [[1, 0], [0, 0]]],
      ['closed by staff', closed, [[1, 0]]],
      ['an unknown product', unknown, [[1, 0], [3, 0]]],
    ];
  }

  it('are saved with the profit, and the migration counts them in the same way', async () => {
    const orders = await ordersOfAllKinds();
    await finance().recompute(orders.map(([, order]) => order.id));
    const all = async () =>
      Object.fromEntries(
        await Promise.all(orders.map(async ([name, order]) => [name, await countsOf(order)])),
      );
    const expected = Object.fromEntries(orders.map(([name, , counts]) => [name, counts]));
    expect(await all()).toEqual(expected);

    // As the rows were before the migration.
    await db.$executeRaw`UPDATE "OrderItemFinance" SET "unitsSold" = 0, "unitsRefunded" = 0`;
    const migration = await readFile(
      new URL('../prisma/migrations/20261225050000_finance_unit_counts/migration.sql', import.meta.url),
      'utf8',
    );
    await db.$executeRawUnsafe(migration.slice(migration.indexOf('WITH lines')));
    expect(await all()).toEqual(expected);
  });
});

describe('recomputing', () => {
  it('takes as many statements for 50 orders as for one', async () => {
    const one = await sell();
    const many = await Promise.all(Array.from({ length: 50 }, () => sell()));
    await Promise.all(
      [one, ...many].map(async (order) => {
        await settle(order, '10.00');
        await refund(order, { line: recorded('1.00') });
      }),
    );
    const single = await countQueries(() => finance().recompute([one.id]));
    const all = await countQueries(() => finance().recompute(many.map(({ id }) => id)));
    expect(all.count).toBe(single.count);
    expect(await db.orderItemFinance.count({ where: { state: 'FINAL' } })).toBe(51);
    // Again, so that rows are updated. No row is added.
    expect((await countQueries(() => finance().recompute([one.id]))).count).toBe(single.count);
    expect(await db.orderItemFinance.count()).toBe(51);
  });

  it('starts the settlements that are missing with as many statements', async () => {
    const one = await sell();
    const many = await Promise.all(Array.from({ length: 50 }, () => sell()));
    const single = await countQueries(() => finance().recompute([one.id]));
    const all = await countQueries(() => finance().recompute(many.map(({ id }) => id)));
    expect(all.count).toBe(single.count);
    expect(await db.orderSettlement.count({ where: { nextReadAt: { not: null } } })).toBe(51);
  });

  it('waits for whoever changes the order, and then sees the change', async () => {
    const order = await sell();
    let running: Promise<void> | undefined;
    await testApp.db.runInTransaction(async (tx) => {
      await lockOrders(tx, [order.id]);
      running = finance().recompute([order.id]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tx.orderItem.update({ where: { id: order.item.id }, data: { unitPriceMyr: '20.00' } });
    });
    await running;
    expect(await rowsOf(order)).toMatchObject([{ earned: '18.00' }]);
  });

  it('can run for the same orders at once, in any order', async () => {
    const ids = (await Promise.all(Array.from({ length: 10 }, () => sell()))).map(({ id }) => id);
    await Promise.all([ids, ids.toReversed(), ids, ids.toReversed()].map((each) => finance().recompute(each)));
    expect(await db.orderItemFinance.count()).toBe(10);
  });
});

describe('a calculation that was lost', () => {
  /** Its job is gone. Like all of these events, it was published `minutes` ago. */
  const lose = async (order: Sold, minutes = 11) => {
    await db.outboxEvent.create({ data: { type: 'finance.stale', entityId: order.id } });
    await age(minutes);
  };
  const age = (minutes: number) => db.$executeRaw`
    UPDATE "OutboxEvent" SET "createdAt" = "createdAt" - ${minutes} * interval '1 minute',
      "publishedAt" = COALESCE("publishedAt", now()) - ${minutes} * interval '1 minute'`;
  const sweep = async () => (await worker.app.get(Sweeper).runOnce()).finances;
  const unhandled = () => db.outboxEvent.count({ where: { type: 'finance.stale', handledAt: null } });

  it('is brought back by the sweep, once', async () => {
    const order = await sell({ channel: 'WEBSITE' });
    await lose(order, 9);
    expect(await sweep()).toBe(0);
    await age(2);
    expect(await sweep()).toBe(1);
    // It is under way.
    expect(await sweep()).toBe(0);
    await worker.runAllJobs();
    expect(await rowsOf(order)).toMatchObject([{ profit: '5.76', state: 'FINAL' }]);
    expect(await unhandled()).toBe(0);
    await age(60);
    expect(await sweep()).toBe(0);
  });

  it('is tried again every 10 minutes for as long as it fails', async () => {
    const order = await sell({ channel: 'WEBSITE' });
    await lose(order);
    expect(await sweep()).toBe(1);
    // That job is lost as well.
    await db.outboxEvent.updateMany({ data: { publishedAt: new Date() } });
    await age(9);
    expect(await sweep()).toBe(0);
    await age(2);
    expect(await sweep()).toBe(1);
    expect(await db.outboxEvent.count()).toBe(3);
  });

  it('is found if its change waited for the order while another calculation ran', async () => {
    const order = await sell({ channel: 'WEBSITE' });
    await testApp.db.runInTransaction(async (tx) => {
      // Its event gets this time, which is before the calculation.
      await tx.$queryRaw`SELECT now()`;
      await finance().recompute([order.id]);
      await lockOrders(tx, [order.id]);
      await tx.orderItem.update({ where: { id: order.item.id }, data: { unitPriceMyr: '20.00' } });
      await tx.$executeRaw`
        INSERT INTO "OutboxEvent" (type, "entityId") VALUES ('finance.stale', ${order.id})`;
    });
    const [event] = await db.outboxEvent.findMany();
    const [row] = await db.orderItemFinance.findMany();
    expect(event!.createdAt.getTime()).toBeLessThanOrEqual(row!.computedAt.getTime());
    await age(11);
    expect(await sweep()).toBe(1);
    await worker.runAllJobs();
    expect(await rowsOf(order)).toMatchObject([{ earned: '20.00' }]);
  });

  it('ends for an order that is not paid', async () => {
    const order = await sell({ paidAt: null });
    await lose(order);
    expect(await sweep()).toBe(1);
    await worker.runAllJobs();
    await age(11);
    expect(await sweep()).toBe(0);
  });

  it('covers every event of the order that was there, published or not, and no other order', async () => {
    const [order, other] = [await sell(), await sell()];
    await db.outboxEvent.createMany({
      data: [order, order, other].map(({ id }) => ({ type: 'finance.stale', entityId: id })),
    });
    await db.outboxEvent.create({ data: { type: 'order.fulfilled', entityId: order.id } });
    await finance().recompute([order.id]);
    const left = await db.outboxEvent.findMany({ where: { handledAt: null }, orderBy: { type: 'asc' } });
    expect(left.map(({ type, entityId }) => [type, entityId])).toEqual([
      ['finance.stale', other.id],
      ['order.fulfilled', order.id],
    ]);
  });

  it('does not wait for the relay, and leaves its event to the sweep', async () => {
    const order = await sell({ channel: 'WEBSITE' });
    await db.outboxEvent.create({ data: { type: 'finance.stale', entityId: order.id } });
    await testApp.db.runInTransaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "OutboxEvent" FOR UPDATE`;
      await finance().recompute([order.id]);
    });
    expect(await rowsOf(order)).toHaveLength(1);
    expect(await unhandled()).toBe(1);
  });
});

describe('the order page of staff', () => {
  const FIELDS = /finance|earned|profit|costMyr|creditMyr|settlement/i;
  const page = async (role: Role, order: { id: string }) => {
    const staff = await signIn(testApp.app, db, role);
    const { status, body } = await staff.get(`/admin/orders/${order.id}`);
    expect(status).toBe(200);
    return body;
  };

  it('explains an estimate, and what the order waits for', async () => {
    const order = await sell({ quantity: 3, unit: { status: 'ISSUED' } });
    await refund(order, { status: 'BUYER_REFUNDED', line: { creditStatus: 'PENDING' } });
    await calculate(order);
    const { finance: total, items } = await page('FINANCE', order);
    const amounts = {
      earnedMyr: '29.38',
      costMyr: '34.56',
      providerCreditMyr: '0.00',
      buyerRefundMyr: '17.28',
      profitMyr: '-5.18',
    };
    expect(total).toEqual({
      ...amounts,
      state: 'ESTIMATED',
      computedAt: expect.any(String),
      sources: {
        earned: { from: 'ESTIMATE', feePct: '10' },
        cost: { from: 'PURCHASES', usdMyrRate: '4' },
        providerCredit: { from: 'PROVIDER_CREDITS', usdMyrRate: '4' },
        buyerRefund: { from: 'REFUNDS', isSubtracted: true },
        profit: { from: 'EARNED_MINUS_COST_PLUS_CREDIT' },
      },
      waitsFor: ['SETTLEMENT_STALE', 'UNIT_OPEN', 'CREDIT_PENDING'].map((code) => ({
        code,
        explanation: expect.stringMatching(/\w+\.$/),
      })),
    });
    expect(items[0].finance).toEqual({ ...amounts, state: 'ESTIMATED' });
  });

  it('says that the marketplace is not asked about an order from before go-live', async () => {
    const order = await sell({ orderedAt: new Date('2019-12-31') });
    await calculate(order);
    expect((await page('FINANCE', order)).finance).toMatchObject({
      state: 'ESTIMATED',
      waitsFor: [
        { code: 'SETTLEMENT_NOT_ASKED', explanation: expect.stringContaining('is not asked') },
      ],
    });
  });

  it('adds the items up, and names the settlement that they come from', async () => {
    const order = await sell({ usdMyrRate: '4.123457' });
    await addItem(order, '30.01');
    const readAt = new Date('2026-12-01T00:00:00Z');
    await settle(order, '33.33', { readAt });
    await calculate(order);
    const { finance: total, items } = await page('ADMIN', order);
    expect(total).toMatchObject({
      state: 'FINAL',
      earnedMyr: '33.33',
      waitsFor: [],
      sources: {
        earned: { from: 'SETTLEMENT', readAt: readAt.toISOString() },
        buyerRefund: { from: 'REFUNDS', isSubtracted: false },
      },
    });
    for (const name of ['earnedMyr', 'costMyr', 'profitMyr']) {
      const parts = items.map((item: { finance: Record<string, string> }) => money(item.finance[name]!));
      expect(total[name]).toBe(toText(parts[0].plus(parts[1])));
    }
  });

  it('says that the website was paid, less the fee', async () => {
    const order = await sell({ channel: 'WEBSITE' });
    await calculate(order);
    expect((await page('FINANCE', order)).finance).toMatchObject({
      state: 'FINAL',
      sources: { earned: { from: 'PAYMENT', feePct: '0' }, buyerRefund: { isSubtracted: true } },
    });
  });

  it('has nothing yet for an order that is not paid or not calculated', async () => {
    const order = await sell({ paidAt: null });
    const { finance: total, items } = await page('ADMIN', order);
    expect([total, items[0].finance]).toEqual([null, null]);
  });

  it('shows none of it to who may not see profit', async () => {
    const order = await sell();
    await calculate(order);
    expect(Object.keys(await page('ADMIN', order))).toContain('finance');
    const { items, ...rest } = await page('OPERATIONS', order);
    const keys = [rest, items[0], items[0].units[0], items[0].units[0].purchases[0]].flatMap(Object.keys);
    expect(keys.filter((key) => FIELDS.test(key) || key === 'usdMyrRate' || key === 'costUsd')).toEqual([]);
    expect(JSON.stringify([rest, items])).not.toMatch(FIELDS);
  });
});
