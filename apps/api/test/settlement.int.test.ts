import { readFileSync } from 'node:fs';
import { money } from '@esim/domain';
import { Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelAdapter, Marketplace } from '../src/channels/channel-adapter.js';
import { ChannelAdapters } from '../src/channels/channels.module.js';
import { Clock } from '../src/clock.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { FinanceService } from '../src/finance/finance.service.js';
import { SettlementService } from '../src/finance/settlement.service.js';
import { OrderIntakeService } from '../src/orders/order-intake.service.js';
import { RetryLater } from '../src/outbox/handlers.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { RefundService } from '../src/refunds/refund.service.js';
import { seed } from '../src/seed.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { createUser } from './helpers/staff.js';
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
  await seed(db, catalogue);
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
  return { earned: row!.earnedMyr.toFixed(2), state: row!.state, open: row!.openReasons };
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
    expect(await profitOf(order)).toEqual({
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
    expect(await profitOf(order)).toEqual({ earned: '15.55', state: 'FINAL', open: [] });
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
    expect(await profitOf(old)).toMatchObject({ open: ['SETTLEMENT_GIVEN_UP'] });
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
    shift = 1000;
    await settlements.readIfDue(order.id);
    slow.open();
    await older;
    expect(await entriesOf(order)).toEqual(['14.00']);
    expect(await settlementOf(order)).toMatchObject({ isFinal: true, nextReadAt: null });
  });
});

describe('a refund', () => {
  it.each(['SHOPEE', 'LAZADA'] as const)('of %s that is paid after the final figure is read at once', async (channel) => {
    const order = await completed({ channel });
    expect(await profitOf(order)).toMatchObject({ state: 'FINAL', earned: '15.55' });
    await payBack(order, '10.00');
    await worker.app.get(FinanceService).recompute([order.id]);
    expect(await profitOf(order)).toEqual({
      earned: '5.55',
      state: 'ESTIMATED',
      open: ['SETTLEMENT_STALE'],
    });
    await worker.runAllJobs();
    expect(await reads()).toBe(2);
    // The marketplace's own figure now, not the estimate.
    expect(await profitOf(order)).toEqual({ earned: '5.55', state: 'FINAL', open: [] });
    expect(await settlementOf(order)).toMatchObject({ isStale: false, nextReadAt: null });
  });

  it('is found by the sweep if its job is lost', async () => {
    const order = await completed();
    await payBack(order);
    await db.outboxEvent.deleteMany();
    expect(await wait(0)).toBe(1);
    expect(await profitOf(order)).toMatchObject({ state: 'FINAL', earned: '-1.73' });
  });

  it('that the marketplace posts late keeps the order open until then', async () => {
    const order = await completed();
    await control(order, 'settlement', { postsRefunds: false });
    await payBack(order);
    await worker.runAllJobs();
    const open = { earned: '-1.73', state: 'ESTIMATED', open: ['SETTLEMENT_STALE'] };
    expect(await profitOf(order)).toEqual(open);
    expect(await wait(DAY)).toBe(1);
    expect(await wait(DAY)).toBe(1);
    expect(await profitOf(order)).toEqual(open);
    await control(order, 'settlement', { postsRefunds: true });
    await wait(DAY);
    expect(await reads()).toBe(5);
    expect(await profitOf(order)).toMatchObject({ earned: '-1.73', state: 'FINAL' });
  });

  it('that never changes the figure is accepted after 14 days', async () => {
    const order = await completed();
    await control(order, 'settlement', { amount: '15.55' });
    await payBack(order);
    await worker.runAllJobs();
    await wait(13 * DAY);
    expect(await profitOf(order)).toMatchObject({ earned: '-1.73', state: 'ESTIMATED' });
    await wait(DAY);
    expect(await profitOf(order)).toMatchObject({ earned: '15.55', state: 'FINAL' });
    expect(await wait(DAY)).toBe(0);
  });

  it('during a read makes what it brings stale', async () => {
    const order = await sell();
    await worker.runAllJobs();
    await complete(order);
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
    await worker.app.get(FinanceService).recompute([order.id]);
    expect(await profitOf(order)).toMatchObject({ earned: '-1.73', open: ['SETTLEMENT_STALE'] });
    shift += 1000;
    read.mockResolvedValueOnce(figure(order, { [order.externalOrderId]: '15.00' }));
    await worker.runAllJobs();
    expect(await profitOf(order)).toMatchObject({ open: ['SETTLEMENT_STALE'] });
    await wait(DAY);
    expect(await profitOf(order)).toEqual({ earned: '-1.73', state: 'FINAL', open: [] });
  });

  it('that grows makes the figure stale again', async () => {
    const order = await completed({ quantity: 3 });
    const id = await payBack(order, '17.28');
    const [unit] = await db.esimUnit.findMany({ orderBy: { unitIndex: 'asc' } });
    const { id: refundId } = await db.refund.findFirstOrThrow();
    await worker.app.get(RefundService).confirmUnits(refundId, [unit!.id], staffId);
    await hear(order, id);
    await worker.runAllJobs();
    expect(await profitOf(order)).toMatchObject({ state: 'FINAL', earned: '29.38' });
    const { refundedAt } = await settlementOf(order);
    // The same report again changes nothing.
    await hear(order, id);
    expect(await settlementOf(order)).toMatchObject({ refundedAt, isStale: false, nextReadAt: null });
    shift = 1000;
    const report = await adapterOf('SHOPEE').fetchRefund(id);
    const line = { ...report.lines[0]!, quantity: 2, amountMyr: money('34.56') };
    const now = new Date(Date.now() + shift);
    await worker.app.get(RefundService).applyMarketplace('SHOPEE', { ...report, lines: [line] }, now);
    expect(await settlementOf(order)).toMatchObject({ isStale: true, nextReadAt: expect.any(Date) });
  });

  it('that pays nothing leaves the figure as it is', async () => {
    const order = await completed();
    await payBack(order, '0.00');
    await worker.runAllJobs();
    expect(await reads()).toBe(1);
    expect(await profitOf(order)).toMatchObject({ earned: '15.55', state: 'FINAL' });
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
    const error = await worker.app.get(SettlementService).readIfDue(order.id);
    expect(error).toBeInstanceOf(RetryLater);
    expect((error as RetryLater).delayMs).toBeGreaterThan(9 * 60_000);
    expect(await settlementOf(order)).toMatchObject({ failedReads: 2, failingSince: first.failingSince });
    shift = HOUR;
    expect(await worker.app.get(SettlementService).readIfDue(order.id)).toBeNull();
    expect(await settlementOf(order)).toMatchObject({
      failedReads: 0,
      failingSince: null,
      readAt: expect.any(Date),
    });
  });

  it('goes on once a day after 24 hours', async () => {
    const order = await sell();
    await mocks.scenario('shopee.finance', 'fail', 3);
    const read = () => worker.app.get(SettlementService).readIfDue(order.id);
    expect(await read()).toBeInstanceOf(RetryLater);
    shift = DAY;
    expect(await read()).toBeInstanceOf(UnrecoverableError);
    shift += 23 * HOUR;
    expect(await read()).toBeNull();
    expect(await reads()).toBe(2);
    shift += 2 * HOUR;
    expect(await read()).toBeInstanceOf(UnrecoverableError);
    expect(await reads()).toBe(3);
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
    shift = 1000;
    await complete(order);
    await settlements.readIfDue(order.id);
    slow.open();
    expect(await older).toBeNull();
    expect(await settlementOf(order)).toMatchObject({ failedReads: 0, nextReadAt: null });
  });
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
    expect(await reads()).toBe(count + 1);
    expect(await profitOf(order)).toMatchObject({ open: ['SETTLEMENT_NOT_FINAL'] });
    await complete(order);
    await wait(DAY);
    expect(await profitOf(order)).toMatchObject({ earned: '-1.73', state: 'FINAL' });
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
