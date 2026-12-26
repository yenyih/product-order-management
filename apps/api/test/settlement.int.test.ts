import { readFileSync } from 'node:fs';
import { money, toText } from '@esim/domain';
import { Logger } from '@nestjs/common';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelAdapter, Marketplace } from '../src/channels/channel-adapter.js';
import { ChannelAdapters } from '../src/channels/channels.module.js';
import { Clock } from '../src/clock.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { FinanceService } from '../src/finance/finance.service.js';
import { SettlementService } from '../src/finance/settlement.service.js';
import type { Prisma } from '../src/generated/prisma/client.js';
import { OrderActions } from '../src/orders/order-actions.service.js';
import { OrderIntakeService } from '../src/orders/order-intake.service.js';
import { RetryLater } from '../src/outbox/handlers.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { RefundService } from '../src/refunds/refund.service.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { createUser } from './helpers/staff.js';
import { seedDatabase } from './helpers/seed.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

/** USD 2.88, and MYR 17.28 for the buyer. */
const PRODUCT_CODE = 'A-0047-ES-AU-K7-MQ-D-4D/60D-1GB';
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const catalogue: unknown = JSON.parse(
  readFileSync(new URL('../../../data/provider-products.json', import.meta.url), 'utf8'),
);

let testApp: TestApp;
let db: PrismaService;
let mocks: TestProviderMock;
let worker: TestWorker;
let staffId: string;
/** What the clock shows, as a distance from the real time. */
let shift: number;
let warn: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  mocks = await startTestProvider();
  testApp = await startTestApp();
  db = testApp.db;
  await seedDatabase(catalogue);
  staffId = (await createUser(db)).id;
  worker = await startTestWorker();
});

afterAll(async () => {
  await worker?.close();
  await mocks?.close();
  await testApp?.close();
});

beforeEach(async () => {
  await mocks.reset();
  await db.$executeRaw`TRUNCATE "Order", "OutboxEvent", "IntegrationToken" CASCADE`;
  shift = 0;
  vi.spyOn(worker.app.get(Clock), 'now').mockImplementation(async () => new Date(Date.now() + shift));
  warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

interface Sold {
  id: string;
  channel: Marketplace;
  externalOrderId: string;
}
const nameOf = (channel: Marketplace) => channel.toLowerCase() as 'shopee' | 'lazada';
const adapterOf = (channel: Marketplace) => worker.app.get(ChannelAdapters).of(channel);
const intake = () => worker.app.get(OrderIntakeService);
const control = ({ channel, externalOrderId }: Sold, action: string, data: object) =>
  mocks.marketplace(nameOf(channel), action, { id: externalOrderId, ...data });

/** A paid order as the marketplace reports it, whose eSIMs are delivered already. */
async function sell({
  channel = 'SHOPEE',
  quantity = 1,
}: { channel?: Marketplace; quantity?: number } = {}): Promise<Sold> {
  const prefix = channel === 'SHOPEE' ? 'SHP' : 'LZD';
  const externalOrderId = await mocks.marketplace(nameOf(channel), 'create', {
    items: [{ sku: `${prefix}-${PRODUCT_CODE}`, quantity, price: '17.28' }],
  });
  const { orderId } = await intake().upsert(await adapterOf(channel).fetchOrder(externalOrderId));
  await db.esimPurchase.updateMany({ data: { status: 'SUCCEEDED', resolvedAt: new Date() } });
  await db.esimUnit.updateMany({ data: { status: 'DELIVERED', deliveredAt: new Date() } });
  // Or the sweep would confirm it, and with that Lazada's mock completes the order.
  await db.order.update({ where: { id: orderId }, data: { channelConfirmedAt: new Date() } });
  await db.outboxEvent.deleteMany({ where: { type: { not: 'finance.stale' } } });
  return { id: orderId, channel, externalOrderId };
}
/** The marketplace won't change its figure any more. */
const complete = (order: Sold) => control(order, 'change', { state: 'completed' });
async function completed(options: Parameters<typeof sell>[0] = {}) {
  const order = await sell(options);
  await complete(order);
  await worker.runAllJobs();
  // Lazada's figure has to stay the same for a day.
  if (order.channel === 'LAZADA') await wait(DAY);
  expect(await profitOf(order)).toMatchObject({ state: 'FINAL' });
  return order;
}

/** The marketplace has paid the buyer back, and we hear of it. The provider credits nothing. */
async function payBack(order: Sold, amount = '17.28', data: { quantity?: number } = {}) {
  const { channel, externalOrderId } = order;
  const id = await mocks.marketplace(nameOf(channel), 'refund', {
    orderId: externalOrderId,
    state: 'refunded',
    amount,
    ...data,
  });
  await hear(order, id);
  return id;
}
async function hear({ id: orderId, channel }: Sold, refundId: string) {
  const readAt = await worker.app.get(Clock).now(db);
  const refunds = worker.app.get(RefundService);
  await refunds.applyMarketplace(channel, await adapterOf(channel).fetchRefund(refundId), readAt);
  const pending = await db.refundLine.findMany({
    where: { orderId, creditStatus: 'PENDING', active: true, appliedAt: { not: null } },
  });
  await pending.reduce(async (before, line) => {
    await before;
    await refunds.recordCredit(line.id, '0', staffId);
  }, Promise.resolve());
  await db.outboxEvent.deleteMany({ where: { type: 'refund.changed' } });
}

/** The marketplace cancels the whole order. */
async function cancel({ channel, externalOrderId }: Sold) {
  const received = await adapterOf(channel).fetchOrder(externalOrderId);
  await intake().upsert({ ...received, paymentState: 'CANCELLED' });
}
/** Staff settle the refund that we opened for the cancelled eSIM, and record what it brought back. */
async function settleCancelled({ id: orderId }: Sold, credit: string) {
  const { id, lines } = await db.refund.findFirstOrThrow({ where: { orderId }, include: { lines: true } });
  const refunds = worker.app.get(RefundService);
  const usageCheckedAt = await worker.app.get(Clock).now(db);
  await db.refundLine.updateMany({ where: { refundId: id }, data: { usageCheckedAt } });
  const amounts = lines.map(({ unitId }) => ({ unitId: unitId!, buyerRefundMyr: '17.28' }));
  await refunds.approve(id, amounts, staffId, { usageUnknown: true });
  await refunds.recordCredit(lines[0]!.id, credit, staffId);
  await db.outboxEvent.deleteMany({ where: { type: 'refund.changed' } });
}

const settlementOf = ({ id }: Sold) =>
  db.orderSettlement.findUniqueOrThrow({ where: { orderId: id } });
const entriesOf = async ({ id }: Sold) =>
  (await db.settlementEntry.findMany({ where: { orderId: id }, orderBy: { externalId: 'asc' } })).map(
    ({ amountMyr }) => amountMyr.toFixed(2),
  );
/** What we earn with the first item, and the state of the order. */
async function profitOf({ id }: Sold) {
  const [row] = await db.orderItemFinance.findMany({
    where: { orderId: id },
    orderBy: { orderItem: { externalLineId: 'asc' } },
  });
  return {
    earned: row!.earnedMyr.toFixed(2),
    profit: row!.profitMyr.toFixed(2),
    state: row!.state,
    open: row!.openReasons,
  };
}
const FINANCE_CALLS = /get_escrow_detail|finance\/transaction/;
const reads = async () => {
  const states = await Promise.all([mocks.marketplaceState('shopee'), mocks.marketplaceState('lazada')]);
  return states.flatMap(({ calls }) => calls).filter((path) => FINANCE_CALLS.test(path)).length;
};
const stale = async ({ id }: Sold) => {
  await db.outboxEvent.create({ data: { type: 'finance.stale', entityId: id } });
  await worker.runAllJobs();
};
/** Time passes, and the sweep finds what is due. */
async function wait(ms: number) {
  shift += ms;
  const found = await worker.app.get(Sweeper).runOnce();
  await worker.runAllJobs();
  return found.settlements;
}
/** Takes over the next reads of a marketplace. */
const onRead = (channel: Marketplace = 'SHOPEE') => vi.spyOn(adapterOf(channel), 'fetchSettlement');
type Figure = Awaited<ReturnType<ChannelAdapter['fetchSettlement']>>;
const figure = (order: Sold, amounts: Record<string, string>, final = true): Figure => ({
  final,
  entries: Object.entries(amounts).map(([externalId, amount]) => ({
    externalId,
    externalLineId: null,
    type: 'test',
    amountMyr: money(amount),
    occurredAt: new Date(),
  })),
});
/** Lets a test decide when something goes on. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open: () => open() };
}

describe('reading what a marketplace pays', () => {
  it.each(['SHOPEE', 'LAZADA'] as const)('of %s starts with the payment, and goes on daily until it is final', async (channel) => {
    const order = await sell({ channel });
    await worker.runAllJobs();
    expect(await reads()).toBe(1);
    expect(await profitOf(order)).toMatchObject({
      earned: '15.55',
      state: 'ESTIMATED',
      open: ['SETTLEMENT_NOT_FINAL'],
    });
    // Other changes calculate the profit, and read nothing.
    await stale(order);
    expect(await wait(23 * HOUR)).toBe(0);
    expect(await reads()).toBe(1);
    await complete(order);
    expect(await wait(HOUR)).toBe(1);
    expect(await reads()).toBe(2);
    expect(await profitOf(order)).toMatchObject({ earned: '15.55', state: 'FINAL', open: [] });
    expect(await settlementOf(order)).toMatchObject({ isFinal: true, nextReadAt: null });
    expect(await wait(3 * DAY)).toBe(0);
    expect(await reads()).toBe(2);
  });

  it('counts nothing twice, takes over what changed, and adds what is new', async () => {
    const order = await sell({ channel: 'LAZADA', quantity: 2 });
    await worker.runAllJobs();
    const before = await entriesOf(order);
    expect(before).toHaveLength(4);
    await wait(DAY);
    expect(await entriesOf(order)).toEqual(before);
    const { entries } = await adapterOf('LAZADA').fetchSettlement(order.externalOrderId);
    const [first, ...others] = entries;
    const extra = { ...first!, externalId: 'EXTRA', externalLineId: 'unknown', amountMyr: money('-0.50') };
    onRead('LAZADA').mockResolvedValueOnce({
      final: true,
      entries: [{ ...first!, amountMyr: money('17.00') }, ...others, extra],
    });
    await wait(DAY);
    const saved = await db.settlementEntry.findMany({ include: { orderItem: true } });
    expect(saved).toHaveLength(5);
    const byId = new Map(saved.map((entry) => [entry.externalId, entry]));
    expect(byId.get(first!.externalId)!.amountMyr.toFixed(2)).toBe('17.00');
    expect(byId.get(first!.externalId)!.orderItem!.externalLineId).toBe(first!.externalLineId);
    expect(byId.get('EXTRA')!.orderItemId).toBeNull();
  });

  it.each(['SHOPEE', 'LAZADA'] as const)('of %s forgets what it does not list any more', async (channel) => {
    const [order, other] = [await sell({ channel }), await sell({ channel })];
    onRead(channel).mockImplementation(async (id) =>
      figure(order, id === other.externalOrderId ? { C: '3.00' } : { A: '10.00', B: '5.00' }),
    );
    await worker.runAllJobs();
    expect(await entriesOf(order)).toEqual(['10.00', '5.00']);
    await db.orderSettlement.updateMany({ data: { nextReadAt: new Date() } });
    onRead(channel).mockImplementation(async (id) =>
      figure(order, id === other.externalOrderId ? { C: '3.00' } : { B: '5.00' }),
    );
    await wait(DAY);
    expect(await entriesOf(order)).toEqual(['5.00']);
    expect(await entriesOf(other)).toEqual(['3.00']);
  });

  it('never moves an entry of another order', async () => {
    const [mine, other] = [await sell(), await sell()];
    onRead().mockImplementation(async (id) =>
      figure(mine, id === other.externalOrderId ? { SAME: '9.00' } : { SAME: '1.00', OWN: '15.00' }),
    );
    await db.outboxEvent.deleteMany({ where: { entityId: mine.id } });
    await worker.runAllJobs();
    await stale(mine);
    expect(await entriesOf(other)).toEqual(['9.00']);
    expect(await entriesOf(mine)).toEqual(['15.00']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`Order ${mine.id}`));
    // The figure lacks a part, so it can't be the final one.
    expect(await profitOf(mine)).toMatchObject({ state: 'ESTIMATED', earned: '15.55' });
    expect(await profitOf(other)).toMatchObject({ state: 'FINAL', earned: '9.00' });
  });

  it('is left out for unpaid orders, and for those from before go-live', async () => {
    const id = await mocks.marketplace('shopee', 'create', {
      items: [{ sku: `SHP-${PRODUCT_CODE}` }],
      state: 'unpaid',
    });
    const received = await adapterOf('SHOPEE').fetchOrder(id);
    await intake().upsert(received);
    await intake().upsert({ ...received, paymentState: 'CANCELLED' });
    await worker.runAllJobs();
    expect(await db.orderSettlement.count()).toBe(0);
    const old = await sell();
    await db.order.update({ where: { id: old.id }, data: { orderedAt: new Date('2019-12-31') } });
    await worker.runAllJobs();
    expect(await reads()).toBe(0);
    expect(await settlementOf(old)).toMatchObject({ readAt: null, nextReadAt: null });
    expect(await profitOf(old)).toMatchObject({ open: ['SETTLEMENT_NOT_ASKED'] });
  });

  it('makes one call for events that come close together', async () => {
    const order = await sell();
    const reply = gate();
    const read = onRead().mockImplementation(async () => {
      await reply.opened;
      return figure(order, { [order.externalOrderId]: '15.55' });
    });
    const settlements = worker.app.get(SettlementService);
    const first = settlements.readIfDue(order.id);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    shift = 60_000;
    expect(await settlements.readIfDue(order.id)).toBeNull();
    // Had the first one been lost, the next would come soon.
    const { nextReadAt } = await settlementOf(order);
    expect(nextReadAt!.getTime() - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    reply.open();
    await first;
    expect(read).toHaveBeenCalledTimes(1);
    expect(await settlementOf(order)).toMatchObject({ isFinal: true, nextReadAt: null });
  });

  it('starts for a paid order that was stored without it', async () => {
    const order = await sell();
    await db.orderSettlement.deleteMany();
    await worker.runAllJobs();
    expect(await reads()).toBe(0);
    expect(await profitOf(order)).toMatchObject({ open: ['SETTLEMENT_NOT_FINAL'] });
    expect((await settlementOf(order)).nextReadAt!.getTime()).toBeLessThanOrEqual(Date.now());
    await complete(order);
    await wait(11 * 60_000);
    expect(await reads()).toBe(1);
    expect(await profitOf(order)).toMatchObject({ earned: '15.55', state: 'FINAL' });
  });

  it('starts 14 days after a refund or cancellation that such an order has had', async () => {
    const [refunded, cancelled] = [await sell(), await sell()];
    await payBack(refunded);
    await cancel(cancelled);
    await db.orderSettlement.deleteMany();
    shift = 3 * DAY;
    await worker.runAllJobs();
    const settlements = await db.orderSettlement.findMany();
    expect(settlements).toHaveLength(2);
    for (const { nextReadAt } of settlements) {
      expect((nextReadAt!.getTime() - Date.now() - shift) / DAY).toBeCloseTo(11, 2);
    }
    expect((await settlementOf(refunded)).refundedAt).toBeTruthy();
    expect(await profitOf(refunded)).toMatchObject({ open: ['SETTLEMENT_STALE'] });
  });

  it('does not start for one that is not paid, or from before go-live', async () => {
    const [unpaid, old] = [await sell(), await sell()];
    await db.order.update({ where: { id: unpaid.id }, data: { paidAt: null } });
    await db.order.update({ where: { id: old.id }, data: { orderedAt: new Date('2019-12-31') } });
    await db.orderSettlement.deleteMany();
    await worker.runAllJobs();
    expect(await db.orderSettlement.count()).toBe(0);
    expect(await profitOf(old)).toMatchObject({ open: ['SETTLEMENT_NOT_ASKED'] });
  });

  it('is brought back by the sweep, but not within 10 minutes after an event', async () => {
    const order = await sell();
    await db.outboxEvent.deleteMany();
    expect(await wait(0)).toBe(1);
    expect(await reads()).toBe(1);
    await db.orderSettlement.updateMany({ data: { nextReadAt: new Date() } });
    expect(await wait(9 * 60_000)).toBe(0);
    expect(await wait(2 * 60_000)).toBe(1);
    expect((await settlementOf(order)).readAt).toBeTruthy();
  });

  it('is saved together with the profit that follows from it, or not at all', async () => {
    const order = await sell();
    await complete(order);
    const crash = vi
      .spyOn(worker.app.get(FinanceService), 'recompute')
      .mockRejectedValue(new Error('crash'));
    await worker.runAllJobs();
    expect(crash).toHaveBeenCalled();
    expect(await reads()).toBeGreaterThan(0);
    expect(await entriesOf(order)).toEqual([]);
    expect(await settlementOf(order)).toMatchObject({ readAt: null, isFinal: false });
    crash.mockRestore();
    await db.outboxEvent.updateMany({
      data: { publishedAt: new Date(Date.now() - HOUR), createdAt: new Date(Date.now() - HOUR) },
    });
    // Until then, the read that crashed could still be going on.
    await wait(6 * 60_000);
    expect(await profitOf(order)).toMatchObject({ earned: '15.55', state: 'FINAL' });
  });

  it('keeps the newer of two that overlap', async () => {
    const order = await sell();
    const slow = gate();
    onRead()
      .mockImplementationOnce(async () => {
        await slow.opened;
        return figure(order, { [order.externalOrderId]: '1.00' }, false);
      })
      .mockResolvedValueOnce(figure(order, { [order.externalOrderId]: '14.00' }));
    const settlements = worker.app.get(SettlementService);
    const older = settlements.readIfDue(order.id);
    await vi.waitFor(() => expect(adapterOf('SHOPEE').fetchSettlement).toHaveBeenCalledTimes(1));
    // The first one takes so long that another may start.
    shift = 6 * 60_000;
    await settlements.readIfDue(order.id);
    slow.open();
    await older;
    expect(await entriesOf(order)).toEqual(['14.00']);
    expect(await settlementOf(order)).toMatchObject({ isFinal: true, nextReadAt: null });
  });
});

describe('a refund', () => {
  /** How long the next read is away, in days. */
  const daysLeft = async (order: Sold) => {
    const { nextReadAt } = await settlementOf(order);
    return nextReadAt && (nextReadAt.getTime() - Date.now() - shift) / DAY;
  };

  it.each(['SHOPEE', 'LAZADA'] as const)('of %s that is paid after the final figure is read 14 days later', async (channel) => {
    const order = await completed({ channel });
    const before = await reads();
    await payBack(order, '10.00');
    await worker.runAllJobs();
    const open = { earned: '5.55', state: 'ESTIMATED', open: ['SETTLEMENT_STALE'] };
    expect(await profitOf(order)).toMatchObject(open);
    expect(await daysLeft(order)).toBeCloseTo(14, 2);
    await wait(13 * DAY);
    expect(await reads()).toBe(before);
    expect(await profitOf(order)).toMatchObject(open);
    expect(await wait(DAY)).toBe(1);
    if (channel === 'LAZADA') {
      // The figure is new, so it has to stay the same for a day.
      expect(await profitOf(order)).toMatchObject({ open: ['SETTLEMENT_NOT_FINAL'] });
      expect(await wait(DAY)).toBe(1);
    }
    // The marketplace's own figure now, not the estimate.
    expect(await profitOf(order)).toMatchObject({ earned: '5.55', state: 'FINAL', open: [] });
    expect(await settlementOf(order)).toMatchObject({ isFinal: true, nextReadAt: null });
  });

  it('is found by the sweep if its job is lost', async () => {
    const order = await completed();
    await payBack(order);
    await db.outboxEvent.deleteMany();
    expect(await wait(14 * DAY)).toBe(1);
    expect(await profitOf(order)).toMatchObject({ state: 'FINAL', earned: '-1.73' });
  });

  it('is not taken for posted because another one was', async () => {
    const order = await completed({ quantity: 3 });
    expect(await profitOf(order)).toMatchObject({ earned: '46.66' });
    const units = await db.esimUnit.findMany({ orderBy: { unitIndex: 'asc' } });
    const payBackUnit = async (index: number) => {
      const id = await payBack(order);
      const refund = await db.refund.findFirstOrThrow({ where: { externalRefundId: id } });
      await worker.app.get(RefundService).confirmUnits(refund.id, [units[index]!.id], staffId);
      await hear(order, id);
      await worker.runAllJobs();
    };
    const amount = (value: string) => control(order, 'settlement', { amount: value });
    await amount('46.66');
    await payBackUnit(0);
    await wait(DAY);
    // Only the first is in the figure after the second was paid.
    await amount('29.38');
    await payBackUnit(1);
    await wait(DAY);
    expect(await profitOf(order)).toMatchObject({ state: 'ESTIMATED', open: ['SETTLEMENT_STALE'] });
    // 14 days after the first one.
    await wait(12 * DAY);
    expect(await profitOf(order)).toMatchObject({ state: 'ESTIMATED' });
    await amount('12.10');
    await wait(DAY);
    expect(await profitOf(order)).toMatchObject({ earned: '12.10', state: 'FINAL' });
  });

  it.each(['0.00', '15.40'])('is not taken for posted because a figure of %s was completed', async (first) => {
    const order = await sell();
    await control(order, 'settlement', { amount: first });
    await worker.runAllJobs();
    await payBack(order);
    await control(order, 'settlement', { amount: '15.55' });
    await complete(order);
    await worker.runAllJobs();
    await wait(DAY);
    // 15.55 without the refund would be +4.03.
    expect(await profitOf(order)).toMatchObject({ profit: '-13.25', state: 'ESTIMATED' });
    await control(order, 'settlement', { amount: '-1.73' });
    await wait(13 * DAY);
    expect(await profitOf(order)).toMatchObject({ profit: '-13.25', state: 'FINAL' });
  });

  it('from before the first read keeps the first figure from being final', async () => {
    const order = await sell();
    await complete(order);
    await control(order, 'settlement', { postsRefunds: false });
    await payBack(order);
    await worker.runAllJobs();
    await wait(DAY);
    expect(await reads()).toBe(0);
    expect(await profitOf(order)).toMatchObject({ profit: '-13.25', state: 'ESTIMATED' });
    await control(order, 'settlement', { postsRefunds: true });
    await wait(13 * DAY);
    expect(await profitOf(order)).toMatchObject({ profit: '-13.25', state: 'FINAL' });
  });

  it('during a read is not in what it brings, and the next read is 14 days after it', async () => {
    const order = await sell();
    await worker.runAllJobs();
    shift = DAY;
    const reply = gate();
    const read = onRead().mockImplementationOnce(async () => {
      await reply.opened;
      return figure(order, { [order.externalOrderId]: '15.00' });
    });
    const running = worker.app.get(SettlementService).readIfDue(order.id);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    shift += 1000;
    // It holds no lock while it waits for the marketplace.
    await payBack(order);
    reply.open();
    await running;
    await worker.runAllJobs();
    expect(await entriesOf(order)).toEqual(['15.00']);
    expect(await profitOf(order)).toMatchObject({ earned: '-1.73', open: ['SETTLEMENT_STALE'] });
    expect(await daysLeft(order)).toBeCloseTo(14, 2);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('during a read that fails does not bring the next one forward', async () => {
    const order = await sell();
    const reply = gate();
    const read = onRead().mockImplementationOnce(async () => {
      await reply.opened;
      throw new Error('mock outage');
    });
    const running = worker.app.get(SettlementService).readIfDue(order.id);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    shift += 1000;
    await payBack(order);
    reply.open();
    // Nothing for the job to wait for.
    expect(await running).toEqual({ failure: null });
    expect(await daysLeft(order)).toBeCloseTo(14, 2);
  });

  it('that grows starts the 14 days again', async () => {
    const order = await completed({ quantity: 3 });
    const id = await payBack(order, '17.28');
    const [unit] = await db.esimUnit.findMany({ orderBy: { unitIndex: 'asc' } });
    const { id: refundId } = await db.refund.findFirstOrThrow();
    await worker.app.get(RefundService).confirmUnits(refundId, [unit!.id], staffId);
    await hear(order, id);
    await worker.runAllJobs();
    await wait(14 * DAY);
    expect(await profitOf(order)).toMatchObject({ state: 'FINAL', earned: '29.38' });
    const { refundedAt } = await settlementOf(order);
    // The same report again changes nothing.
    await hear(order, id);
    expect(await settlementOf(order)).toMatchObject({ refundedAt, isFinal: true, nextReadAt: null });
    shift += 1000;
    const report = await adapterOf('SHOPEE').fetchRefund(id);
    const line = { ...report.lines[0]!, quantity: 2, amountMyr: money('34.56') };
    const now = new Date(Date.now() + shift);
    await worker.app.get(RefundService).applyMarketplace('SHOPEE', { ...report, lines: [line] }, now);
    expect(await settlementOf(order)).toMatchObject({ isFinal: false });
    expect(await daysLeft(order)).toBeCloseTo(14, 2);
  });

  it('that pays nothing leaves the figure as it is', async () => {
    const order = await completed();
    await payBack(order, '0.00');
    await worker.runAllJobs();
    expect(await reads()).toBe(1);
    expect(await profitOf(order)).toMatchObject({ earned: '15.55', state: 'FINAL' });
  });
});

describe('a refund report that does not fit the order', () => {
  it('keeps the order open until staff have acknowledged it', async () => {
    const order = await completed();
    const now = await worker.app.get(Clock).now(db);
    const report = {
      externalRefundId: 'R-UNKNOWN',
      externalOrderId: order.externalOrderId,
      status: 'REFUNDED' as const,
      lines: [{ externalLineId: 'unknown', quantity: 1, amountMyr: money('17.28') }],
    };
    await worker.app.get(RefundService).applyMarketplace('SHOPEE', report, now);
    await worker.runAllJobs();
    expect(await profitOf(order)).toMatchObject({ state: 'ESTIMATED', open: ['REFUND_CONFLICT'] });
    const facts = await db.attentionFact.findMany({ where: { orderId: order.id } });
    const seen = [{ code: 'REFUND_CONFLICT' as const, factIds: facts.map(({ id }) => id) }];
    await testApp.app.get(OrderActions).acknowledge(order.id, seen, staffId);
    const count = await reads();
    await worker.runAllJobs();
    // The buyer may have been paid back.
    expect(await profitOf(order)).toMatchObject({ state: 'ESTIMATED', open: ['SETTLEMENT_STALE'] });
    await wait(13 * DAY);
    expect(await reads()).toBe(count);
    await wait(DAY);
    expect(await reads()).toBe(count + 1);
    expect(await profitOf(order)).toMatchObject({ earned: '15.55', state: 'FINAL' });
  });

  it('counts from its acknowledgement for an order that was stored without a settlement', async () => {
    const order = await sell();
    const acknowledgedAt = new Date();
    await db.attentionFact.create({
      data: {
        orderId: order.id,
        code: 'REFUND_CONFLICT',
        facts: 'test',
        acknowledgedAt,
        acknowledgedById: staffId,
      },
    });
    await db.orderSettlement.deleteMany();
    await worker.runAllJobs();
    expect(await settlementOf(order)).toMatchObject({
      refundedAt: acknowledgedAt,
      nextReadAt: new Date(acknowledgedAt.getTime() + 14 * DAY),
    });
  });
});

describe('a cancelled order', () => {
  /** Paid, and nothing bought yet. */
  const sellUnbought = async () => {
    const order = await sell();
    await db.esimPurchase.updateMany({ data: { status: 'CREATED', resolvedAt: null } });
    await db.esimUnit.updateMany({ data: { status: 'PENDING', deliveredAt: null } });
    return order;
  };

  it('that was never bought is final 14 days later, at what the marketplace pays', async () => {
    const order = await sellUnbought();
    await worker.runAllJobs();
    await cancel(order);
    onRead().mockResolvedValue({ final: false, entries: [] });
    await worker.runAllJobs();
    await wait(13 * DAY);
    expect(await reads()).toBe(1);
    expect(await profitOf(order)).toMatchObject({ state: 'ESTIMATED', open: ['SETTLEMENT_STALE'] });
    await wait(DAY);
    expect(await profitOf(order)).toMatchObject({ earned: '0.00', profit: '0.00', state: 'FINAL' });
    expect(await settlementOf(order)).toMatchObject({ nextReadAt: null });
  });

  it('of Lazada is not final at what was listed before the cancellation', async () => {
    const order = await sell({ channel: 'LAZADA' });
    await db.esimPurchase.updateMany({ data: { status: 'CREATED', resolvedAt: null } });
    await db.esimUnit.updateMany({ data: { status: 'PENDING', deliveredAt: null } });
    await worker.runAllJobs();
    expect(await entriesOf(order)).toEqual(['17.28', '-1.73']);
    shift = DAY;
    await cancel(order);
    await worker.runAllJobs();
    onRead('LAZADA').mockResolvedValue({ final: false, entries: [] });
    await wait(14 * DAY);
    expect(await entriesOf(order)).toEqual([]);
    // 0.00 is a new total.
    expect(await profitOf(order)).toMatchObject({ earned: '0.00', state: 'ESTIMATED' });
    await wait(DAY);
    expect(await profitOf(order)).toMatchObject({ earned: '0.00', profit: '0.00', state: 'FINAL' });
  });

  it.each([
    ['0', '-11.52'],
    ['2.88', '0.00'],
  ])('that was bought, refunded and credited with USD %s ends at %s', async (credit, profit) => {
    const order = await sell();
    await worker.runAllJobs();
    await cancel(order);
    await wait(2 * DAY);
    await settleCancelled(order, credit);
    await control(order, 'change', { state: 'cancelled' });
    await control(order, 'settlement', { amount: '0.00' });
    await worker.runAllJobs();
    // 14 days after the cancellation, and 12 after the refund.
    await wait(12 * DAY);
    expect(await profitOf(order)).toMatchObject({ state: 'ESTIMATED', open: ['SETTLEMENT_STALE'] });
    await wait(2 * DAY);
    expect(await profitOf(order)).toMatchObject({ profit, state: 'FINAL', open: [] });
  });

  it('keeps a read that was going on from making it final', async () => {
    const order = await sellUnbought();
    const reply = gate();
    const read = onRead().mockImplementationOnce(async () => {
      await reply.opened;
      return figure(order, { [order.externalOrderId]: '15.55' });
    });
    const running = worker.app.get(SettlementService).readIfDue(order.id);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    shift += 1000;
    await cancel(order);
    reply.open();
    await running;
    await worker.runAllJobs();
    expect(await profitOf(order)).toMatchObject({ earned: '0.00', state: 'ESTIMATED' });
    const { isFinal, nextReadAt } = await settlementOf(order);
    expect(isFinal).toBe(false);
    expect((nextReadAt!.getTime() - Date.now() - shift) / DAY).toBeCloseTo(14, 2);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('is read again if it was final before', async () => {
    const order = await completed();
    await cancel(order);
    await worker.runAllJobs();
    expect(await profitOf(order)).toMatchObject({ state: 'ESTIMATED' });
    expect(await settlementOf(order)).toMatchObject({ isFinal: false, nextReadAt: expect.any(Date) });
  });

  it('counts an eSIM that the provider sold us after it was final', async () => {
    const order = await sellUnbought();
    await cancel(order);
    await control(order, 'settlement', { amount: '0.00' });
    await worker.runAllJobs();
    await wait(14 * DAY);
    expect(await profitOf(order)).toMatchObject({ profit: '0.00', state: 'FINAL' });
    const count = await reads();
    await db.esimPurchase.updateMany({ data: { status: 'SUCCEEDED' } });
    await stale(order);
    expect(await profitOf(order)).toMatchObject({ profit: '-11.52', open: ['SPARE_ESIM'] });
    const { id } = await db.esimPurchase.findFirstOrThrow();
    await worker.app.get(RefundService).recordSpareCredit(id, '1.00', staffId);
    await worker.runAllJobs();
    // What the marketplace pays has nothing to do with it.
    expect(await profitOf(order)).toMatchObject({ profit: '-7.52', state: 'FINAL' });
    expect(await reads()).toBe(count);
  });

  it('is not one that staff closed without buying', async () => {
    const order = await sellUnbought();
    await db.esimUnit.updateMany({ data: { status: 'CANCELLED' } });
    await db.esimPurchase.updateMany({ data: { status: 'CANCELLED' } });
    await worker.runAllJobs();
    await wait(20 * DAY);
    expect(await profitOf(order)).toMatchObject({ earned: '15.55', open: ['SETTLEMENT_NOT_FINAL'] });
    await complete(order);
    await wait(DAY);
    expect(await profitOf(order)).toMatchObject({ earned: '15.55', state: 'FINAL' });
  });
});

describe('the figure of Lazada', () => {
  const twoItems = async () => {
    const order = await sell({ channel: 'LAZADA', quantity: 2 });
    const items = await db.orderItem.findMany({ orderBy: { externalLineId: 'asc' } });
    const { entries } = await adapterOf('LAZADA').fetchSettlement(order.externalOrderId);
    const of = (index: number) =>
      entries.filter(({ externalLineId }) => externalLineId === items[index]!.externalLineId);
    return { order, items, first: { final: true, entries: of(0) }, all: { final: true, entries } };
  };

  it('is not final while an item has no entry, however often it stays the same', async () => {
    const { order, first, all } = await twoItems();
    const read = onRead('LAZADA').mockResolvedValue(first);
    await worker.runAllJobs();
    await wait(DAY);
    await wait(DAY);
    // -7.49 with the first item alone.
    expect(await profitOf(order)).toMatchObject({ state: 'ESTIMATED', open: ['SETTLEMENT_NOT_FINAL'] });
    read.mockResolvedValue(all);
    await wait(DAY);
    // Complete, but new.
    expect(await profitOf(order)).toMatchObject({ state: 'ESTIMATED' });
    await wait(DAY);
    const rows = await db.orderItemFinance.findMany();
    expect(rows.map(({ state, profitMyr }) => [state, profitMyr.toFixed(2)])).toEqual([
      ['FINAL', '4.03'],
      ['FINAL', '4.03'],
    ]);
  });

  it('waits 14 days for the part of an item that was cancelled, and needs no entry for it', async () => {
    const { order, items, first, all } = await twoItems();
    // Staff closed the second item without buying.
    const second = { orderItemId: items[1]!.id };
    await db.esimPurchase.updateMany({ where: { unit: second }, data: { status: 'CANCELLED' } });
    await db.esimUnit.updateMany({ where: second, data: { status: 'CANCELLED' } });
    const total = async () => {
      const rows = await db.orderItemFinance.findMany();
      const earned = rows.reduce((sum, row) => sum.plus(money(row.earnedMyr)), money('0'));
      return [toText(earned), rows[0]!.state];
    };
    const read = onRead('LAZADA').mockResolvedValue(all);
    await worker.runAllJobs();
    await wait(DAY);
    expect(await total()).toEqual(['31.10', 'FINAL']);
    const received = await adapterOf('LAZADA').fetchOrder(order.externalOrderId);
    await intake().upsert({ ...received, cancelledLineIds: [items[1]!.externalLineId] });
    await worker.runAllJobs();
    expect(await total()).toEqual(['15.55', 'ESTIMATED']);
    await wait(DAY);
    await wait(DAY);
    expect(await total()).toEqual(['15.55', 'ESTIMATED']);
    expect(await profitOf(order)).toMatchObject({ open: ['SETTLEMENT_STALE'] });
    expect(read).toHaveBeenCalledTimes(2);
    read.mockResolvedValue(first);
    await wait(12 * DAY);
    expect(read).toHaveBeenCalledTimes(3);
    expect(await total()).toEqual(['15.55', 'ESTIMATED']);
    await wait(DAY);
    expect(await total()).toEqual(['15.55', 'FINAL']);
  });
});

describe('a read that fails', () => {
  it('waits longer each time, while the profit is still calculated', async () => {
    const order = await sell();
    await mocks.scenario('shopee.finance', 'fail', 2);
    await worker.runAllJobs();
    // Not due before its delay is over, although the job runs again at once here.
    expect(await reads()).toBe(1);
    expect(await profitOf(order)).toMatchObject({ earned: '15.55', state: 'ESTIMATED' });
    const first = await settlementOf(order);
    expect(first).toMatchObject({ readAt: null, failedReads: 1 });
    const delay = first.nextReadAt!.getTime() - first.failingSince!.getTime();
    expect(delay).toBeGreaterThanOrEqual(30_000);
    expect(delay).toBeLessThanOrEqual(36_000);
    shift = 10 * 60_000;
    const failed = await worker.app.get(SettlementService).readIfDue(order.id);
    expect(failed!.failure).toBeInstanceOf(RetryLater);
    expect((failed!.failure as RetryLater).delayMs).toBeGreaterThan(9 * 60_000);
    expect(await settlementOf(order)).toMatchObject({ failedReads: 2, failingSince: first.failingSince });
    shift = HOUR;
    expect(await worker.app.get(SettlementService).readIfDue(order.id)).toEqual({ failure: null });
    expect(await settlementOf(order)).toMatchObject({
      failedReads: 0,
      failingSince: null,
      readAt: expect.any(Date),
    });
  });

  it('goes on once a day after 24 hours, with one warning and no failed job', async () => {
    const order = await sell();
    await mocks.scenario('shopee.finance', 'fail', 4);
    const about = (text: string) =>
      warn.mock.calls.filter(([message]: unknown[]) => String(message).includes(text)).length;
    await worker.runAllJobs();
    expect(await reads()).toBe(1);
    expect(about('once a day')).toBe(0);
    await wait(DAY);
    expect(await reads()).toBe(2);
    expect(about('once a day')).toBe(1);
    await wait(23 * HOUR);
    expect(await reads()).toBe(2);
    await wait(HOUR);
    await wait(DAY);
    expect(await reads()).toBe(4);
    expect(await settlementOf(order)).toMatchObject({ failedReads: 4, readAt: null });
    expect(about('once a day')).toBe(1);
    expect(about('has to wait')).toBe(1);
    const failed = await worker.failedJobs();
    expect(failed.filter(({ entityId }) => entityId === order.id)).toEqual([]);
    await wait(DAY);
    expect(await settlementOf(order)).toMatchObject({ failedReads: 0, readAt: expect.any(Date) });
  });

  it('does not undo a newer one that worked', async () => {
    const order = await sell();
    const slow = gate();
    onRead().mockImplementationOnce(async () => {
      await slow.opened;
      throw new Error('too late');
    });
    const settlements = worker.app.get(SettlementService);
    const older = settlements.readIfDue(order.id);
    await vi.waitFor(() => expect(adapterOf('SHOPEE').fetchSettlement).toHaveBeenCalledTimes(1));
    shift = 6 * 60_000;
    await complete(order);
    await settlements.readIfDue(order.id);
    slow.open();
    expect(await older).toBeNull();
    expect(await settlementOf(order)).toMatchObject({ failedReads: 0, nextReadAt: null });
  });
});

it('is not planned again by one that fails after another has brought the final figure', async () => {
  const order = await sell();
  const [slow, slower] = [gate(), gate()];
  const read = onRead()
    .mockImplementationOnce(async () => {
      await slow.opened;
      return figure(order, { [order.externalOrderId]: '15.55' });
    })
    .mockImplementationOnce(async () => {
      await slower.opened;
      throw new Error('mock outage');
    });
  const settlements = worker.app.get(SettlementService);
  const older = settlements.readIfDue(order.id);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  shift = 6 * 60_000;
  const newer = settlements.readIfDue(order.id);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  slow.open();
  await older;
  slower.open();
  expect((await newer)?.failure ?? null).toBeNull();
  expect(await settlementOf(order)).toMatchObject({ isFinal: true, nextReadAt: null });
});

describe('giving up', () => {
  const warnings = () => warn.mock.calls.filter(([text]: unknown[]) => String(text).includes('gave up')).length;

  it('comes 120 days after the order, once, until there is another refund', async () => {
    const order = await sell();
    await worker.runAllJobs();
    await wait(119 * DAY);
    expect(await settlementOf(order)).toMatchObject({ nextReadAt: expect.any(Date) });
    expect(warnings()).toBe(0);
    await wait(DAY);
    expect(await settlementOf(order)).toMatchObject({ isFinal: false, nextReadAt: null });
    expect(await profitOf(order)).toMatchObject({ state: 'ESTIMATED', open: ['SETTLEMENT_GIVEN_UP'] });
    expect(warnings()).toBe(1);
    const count = await reads();
    expect(await wait(5 * DAY)).toBe(0);
    await stale(order);
    expect([await reads(), warnings()]).toEqual([count, 1]);

    await payBack(order);
    await worker.runAllJobs();
    expect(await profitOf(order)).toMatchObject({ open: ['SETTLEMENT_STALE'] });
    await wait(14 * DAY);
    expect(await reads()).toBe(count + 1);
    expect(await profitOf(order)).toMatchObject({ open: ['SETTLEMENT_NOT_FINAL'] });
    await complete(order);
    await wait(DAY);
    expect(await profitOf(order)).toMatchObject({ earned: '-1.73', state: 'FINAL' });
  });

  it('comes 30 days after a late refund', async () => {
    const order = await sell();
    await worker.runAllJobs();
    await wait(110 * DAY);
    await payBack(order);
    await worker.runAllJobs();
    await wait(29 * DAY);
    expect(await settlementOf(order)).toMatchObject({ nextReadAt: expect.any(Date) });
    expect(warnings()).toBe(0);
    await wait(DAY);
    expect(await settlementOf(order)).toMatchObject({ isFinal: false, nextReadAt: null });
    expect(warnings()).toBe(1);
  });

  it('ends with a cancellation too', async () => {
    const order = await sell();
    await worker.runAllJobs();
    await wait(121 * DAY);
    expect(await settlementOf(order)).toMatchObject({ nextReadAt: null });
    await cancel(order);
    expect(await settlementOf(order)).toMatchObject({ nextReadAt: expect.any(Date) });
  });

  describe('on an order of Lazada that is first read after its time', () => {
    const sellOld = async () => {
      const order = await sell({ channel: 'LAZADA' });
      await complete(order);
      const orderedAt = new Date(Date.now() - 130 * DAY);
      await db.order.update({ where: { id: order.id }, data: { orderedAt } });
      return order;
    };
    const entry = (externalId: string, amount: string, externalLineId: string | null) => ({
      ...figure({} as Sold, { [externalId]: amount }).entries[0]!,
      externalLineId,
    });

    it('waits for a second read, which can be final', async () => {
      const order = await sellOld();
      await worker.runAllJobs();
      expect(warnings()).toBe(0);
      expect(await profitOf(order)).toMatchObject({ open: ['SETTLEMENT_NOT_FINAL'] });
      expect(await wait(DAY)).toBe(1);
      expect(await profitOf(order)).toMatchObject({ earned: '15.55', state: 'FINAL' });
      expect(warnings()).toBe(0);
    });

    it('comes after the second read if the total has changed, and after the first if it lacks an item', async () => {
      const order = await sellOld();
      const { externalLineId } = await db.orderItem.findFirstOrThrow();
      const read = onRead('LAZADA')
        .mockResolvedValueOnce({ final: true, entries: [entry('A', '15.55', externalLineId)] })
        .mockResolvedValue({ final: true, entries: [entry('A', '15.00', externalLineId)] });
      await worker.runAllJobs();
      await wait(DAY);
      expect(await profitOf(order)).toMatchObject({ open: ['SETTLEMENT_GIVEN_UP'] });
      expect(warnings()).toBe(1);
      expect(await wait(2 * DAY)).toBe(0);
      expect(read).toHaveBeenCalledTimes(2);
      // A read that is planned later gets its second one as well.
      await db.orderSettlement.updateMany({ data: { nextReadAt: new Date() } });
      read.mockResolvedValue({ final: true, entries: [entry('A', '14.00', externalLineId)] });
      await wait(0);
      await wait(DAY);
      expect(await profitOf(order)).toMatchObject({ earned: '14.00', state: 'FINAL' });

      const other = await sellOld();
      read.mockResolvedValue({ final: true, entries: [entry('B', '15.55', null)] });
      await stale(other);
      expect(await profitOf(other)).toMatchObject({ open: ['SETTLEMENT_GIVEN_UP'] });
    });
  });

  it('also comes if the marketplace never answers', async () => {
    const order = await sell();
    await mocks.scenario('shopee.finance', 'fail', 9);
    await worker.runAllJobs();
    await wait(121 * DAY);
    expect(await settlementOf(order)).toMatchObject({ readAt: null, nextReadAt: null });
    expect(warnings()).toBe(1);
  });
});

describe('the migration for cancelled orders', () => {
  /** It only changes data, so it can run again. */
  const migrate = async () => {
    const file = '../prisma/migrations/20261225040000_settlement_reread/migration.sql';
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query(readFileSync(new URL(file, import.meta.url), 'utf8'));
    } finally {
      await client.end();
    }
  };
  const ago = (days: number) => new Date(Date.now() - days * DAY);
  const put = async (
    { id }: Sold,
    data: Prisma.OrderSettlementUncheckedUpdateInput,
    cancelled: { order?: Date; item?: Date } = {},
  ) => {
    await db.orderSettlement.update({ where: { orderId: id }, data: { nextReadAt: null, ...data } });
    await db.order.update({ where: { id }, data: { cancelledAt: cancelled.order ?? null } });
    if (!cancelled.item) return;
    const { id: itemId } = await db.orderItem.findFirstOrThrow({ where: { orderId: id } });
    await db.orderItem.update({ where: { id: itemId }, data: { cancelledAt: cancelled.item } });
  };
  const daysLeft = async (order: Sold) => {
    const { nextReadAt } = await settlementOf(order);
    // Without the sum, a time that has just passed would give -0.
    return nextReadAt && Math.round((nextReadAt.getTime() - Date.now()) / DAY) + 0;
  };

  it('reads again those that were given up, if nothing is left of them and we ever asked', async () => {
    const givenUp = { isFinal: false, readAt: ago(40) };
    const all = await sell();
    await put(all, givenUp, { order: ago(80) });
    const items = await sell();
    await put(items, givenUp, { item: ago(80) });
    const never = await sell();
    await put(never, { failedReads: 3, failingSince: ago(80) }, { order: ago(80) });
    const beforeGoLive = await sell();
    await put(beforeGoLive, {}, { order: ago(80) });
    const partly = await sell({ channel: 'LAZADA', quantity: 2 });
    await put(partly, givenUp, { item: ago(80) });
    const open = await sell();
    await put(open, givenUp);
    await migrate();
    const orders = [all, items, never, beforeGoLive, partly, open];
    expect(await Promise.all(orders.map(daysLeft))).toEqual([0, 0, 0, null, null, null]);
  });

  it('reads again those that became final within 14 days after an item was cancelled', async () => {
    const partly = () => sell({ channel: 'LAZADA', quantity: 2 });
    const early = await partly();
    await put(early, { isFinal: true, readAt: ago(1) }, { item: ago(3) });
    const old = await partly();
    await put(old, { isFinal: true, readAt: ago(20) }, { item: ago(30) });
    const late = await partly();
    await put(late, { isFinal: true, readAt: ago(5) }, { item: ago(19) });
    const untouched = await partly();
    await put(untouched, { isFinal: true, readAt: ago(5) });
    await db.outboxEvent.deleteMany();
    await migrate();
    expect(await Promise.all([early, old, late, untouched].map(daysLeft))).toEqual([11, 0, null, null]);
    const isFinal = async (order: Sold) => (await settlementOf(order)).isFinal;
    expect(await Promise.all([early, old, late, untouched].map(isFinal))).toEqual([false, false, true, true]);
    const events = await db.outboxEvent.findMany();
    expect(events.map(({ entityId }) => entityId).sort()).toEqual([early.id, old.id].sort());
  });
});

it('the sweep takes the settlements that are due the longest, and the rest the next time', async () => {
  await db.$executeRaw`
    WITH orders AS (
      INSERT INTO "Order" (channel, "externalOrderId", "grossMyr", "usdMyrRate", "orderedAt")
      SELECT 'SHOPEE', 'DUE' || n, 1, 4, now() FROM generate_series(1, 1002) n
      RETURNING id, "externalOrderId")
    INSERT INTO "OrderSettlement" ("orderId", "nextReadAt")
    SELECT id, now() - interval '1 minute' * substr("externalOrderId", 4)::int FROM orders`;
  const sweeper = worker.app.get(Sweeper);
  const queued = async () => {
    const rows = await db.$queryRaw<{ number: string }[]>`
      SELECT o."externalOrderId" AS number FROM "OutboxEvent" e JOIN "Order" o ON o.id::text = e."entityId"
      WHERE e.type = 'finance.stale' AND o."externalOrderId" LIKE 'DUE%'`;
    return new Set(rows.map(({ number }) => number));
  };
  expect((await sweeper.runOnce()).settlements).toBe(1000);
  const first = await queued();
  expect(['DUE1', 'DUE2', 'DUE3', 'DUE1002'].map((number) => first.has(number))).toEqual([
    false,
    false,
    true,
    true,
  ]);
  expect((await sweeper.runOnce()).settlements).toBe(2);
  expect((await queued()).size).toBe(1002);
});
