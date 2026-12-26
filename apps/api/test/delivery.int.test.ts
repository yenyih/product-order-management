import { createHash, createHmac } from 'node:crypto';
import { money } from '@esim/domain';
import { Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { UnrecoverableError } from 'bullmq';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FulfilledHandler } from '../src/channels/fulfilled.handler.js';
import { Clock } from '../src/clock.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { FinanceHandler } from '../src/finance/finance.handler.js';
import { DeliveryService } from '../src/fulfilment/delivery.service.js';
import { MailError, Mailer } from '../src/fulfilment/mailer.js';
import { OrderPageLinks } from '../src/fulfilment/page-links.js';
import type { Channel, UnitStatus } from '../src/generated/prisma/client.js';
import { type NormalisedOrder, OrderIntakeService } from '../src/orders/order-intake.service.js';
import { RetryLater } from '../src/outbox/handlers.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { createListing, createOrder, createPurchase } from './helpers/factories.js';
import { startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

const MINUTE = 60_000;
const BUYER = 'buyer@example.com';

let testApp: TestApp;
let db: PrismaService;
let valkey: Redis;
let mocks: TestProviderMock;
let worker: TestWorker;
let delivery: DeliveryService;
/** What the clock shows. Only `later` moves it. */
let now: number;
/** The orders reported as fulfilled, once per event. */
let fulfilled: string[];
let logs: ReturnType<typeof vi.spyOn>[];

beforeAll(async () => {
  testApp = await startTestApp();
  db = testApp.db;
  valkey = new Redis(testApp.valkeyUrl);
  mocks = await startTestProvider();
  await db.pricingSetting.create({ data: { markup: '1.5', usdMyrRate: '4' } });
});

afterAll(async () => {
  valkey?.disconnect();
  await mocks?.close();
  await testApp?.close();
});

beforeEach(async () => {
  await mocks.reset();
  await db.$executeRaw`TRUNCATE "Order", "OutboxEvent" CASCADE`;
  await valkey.flushdb();
  worker = await startTestWorker({ without: [FulfilledHandler, FinanceHandler] });
  delivery = worker.app.get(DeliveryService);
  now = Date.now();
  vi.spyOn(worker.app.get(Clock), 'now').mockImplementation(async () => new Date(now));
  fulfilled = [];
  worker.handlers.registerHandler('order.fulfilled', async (id) => void fulfilled.push(id));
  worker.handlers.registerHandler('finance.stale', async () => {});
  logs = (['log', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(Logger.prototype, level).mockImplementation(() => {}),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  await worker?.close();
});

const later = (ms: number) => (now += ms);
const logged = () => JSON.stringify(logs.flatMap((spy) => spy.mock.calls));

const qrCodeOf = (unitId: string) => `LPA:1$rsp.example$${unitId}`;

/** Gives the unit the eSIM of a successful purchase, as the provider's result does. */
async function issue(unitId: string) {
  await createPurchase(db, unitId, {
    status: 'SUCCEEDED',
    iccid: `ICCID-${unitId}`,
    providerOrderNo: `PV-${unitId}`,
    qrCode: qrCodeOf(unitId),
  });
  await db.esimUnit.update({ where: { id: unitId }, data: { status: 'ISSUED' } });
}

async function sold({
  quantity = 1,
  issued = quantity,
  channel = 'SHOPEE',
  buyerEmail = BUYER,
}: { quantity?: number; issued?: number; channel?: Channel; buyerEmail?: string | null } = {}) {
  const order = await createOrder(db, { quantity, channel, buyerEmail, paidAt: new Date() });
  const units = [...order.units].sort((a, b) => a.unitIndex - b.unitIndex).map(({ id }) => id);
  await Promise.all(units.slice(0, issued).map(issue));
  return { ...order, units, unitId: units[0]! };
}

const orderFor = (sku: string, data: Partial<NormalisedOrder> = {}): NormalisedOrder => ({
  channel: 'SHOPEE',
  externalOrderId: 'INTAKE-1',
  paymentState: 'PAID',
  buyerName: null,
  buyerEmail: null,
  orderedAt: new Date(),
  paidAt: new Date(),
  items: [{ externalLineId: '1', sku, title: '', unitPriceMyr: money('17.28'), quantity: 3 }],
  ...data,
});

/** A paid order of 3 units, 2 of them issued. */
async function soldThroughIntake(data: Partial<NormalisedOrder>) {
  const listing = await createListing(db);
  const intake = testApp.app.get(OrderIntakeService);
  const order = orderFor(listing.variations[0]!.sku, data);
  const { orderId } = await intake.upsert(order);
  const units = (await db.esimUnit.findMany({ orderBy: { unitIndex: 'asc' } })).map((u) => u.id);
  await db.esimPurchase.deleteMany();
  await db.outboxEvent.deleteMany();
  await Promise.all(units.slice(0, 2).map(issue));
  return { order, orderId, units, intake };
}

const orderOf = (id: string) => db.order.findUniqueOrThrow({ where: { id } });
const statuses = async (units: string[]) => {
  const rows = await db.esimUnit.findMany({ where: { id: { in: units } } });
  return units.map((id) => rows.find((row) => row.id === id)!.status);
};
const attemptsOf = (unitId: string) =>
  db.deliveryAttempt.findMany({ where: { unitId }, orderBy: { id: 'asc' } });
const setUnit = (unitId: string, data: { status?: UnitStatus; deliveryHold?: boolean }) =>
  db.esimUnit.update({ where: { id: unitId }, data });
const tokenOf = (orderId: string) =>
  createHmac('sha256', process.env.ORDER_PAGE_SECRET!).update(`v1:${orderId}`).digest('base64url');
const linkOf = (orderId: string) => `${process.env.ORDER_PAGE_URL}/${tokenOf(orderId)}`;
const page = (token: string) => request(testApp.app.getHttpServer()).get(`/v1/order-page/${token}`);
const events = async (type: string) =>
  (await db.outboxEvent.findMany({ where: { type } })).map(({ entityId }) => entityId).sort();

async function runJobs() {
  await worker.runAllJobs();
  expect(await worker.failedJobs()).toEqual([]);
}

/** Does `during` while the email is on its way. */
function whileSending(during: () => Promise<unknown>) {
  const mailer = worker.app.get(Mailer);
  const send = mailer.send.bind(mailer);
  vi.spyOn(mailer, 'send').mockImplementationOnce(async (mail) => {
    await during();
    await send(mail);
  });
}

describe('deliver', () => {
  it('emails a link once, and marks the unit delivered', async () => {
    const order = await sold();
    expect(await delivery.deliver(order.unitId)).toBe('SENT');
    expect(await delivery.deliver(order.unitId)).toBe('ALREADY_SENT');

    const mails = await mocks.mails();
    expect(mails).toEqual([
      {
        to: BUYER,
        subject: `Your eSIM is ready (order ${order.externalOrderId})`,
        text: expect.stringContaining(linkOf(order.id)),
      },
    ]);
    expect(mails[0]!.text).toContain(`Order ${order.externalOrderId}: 1 eSIM is ready.`);
    expect(mails[0]!.text).not.toContain('LPA:');
    const unit = await db.esimUnit.findUniqueOrThrow({ where: { id: order.unitId } });
    expect(unit.status).toBe('DELIVERED');
    expect(unit.deliveredAt).toEqual(new Date(now));
    expect(await attemptsOf(order.unitId)).toMatchObject([
      { medium: 'EMAIL', status: 'SENT', sentAt: new Date(now), error: null },
    ]);
    expect(await orderOf(order.id)).toMatchObject({
      status: 'DELIVERED',
      accessTokenHash: createHash('sha256').update(tokenOf(order.id)).digest('hex'),
    });
    expect(await events('order.fulfilled')).toEqual([order.id]);
    expect(await events('finance.stale')).toEqual([order.id]);
    expect(logged()).not.toContain('LPA:');
    expect(logged()).not.toContain(BUYER);
    expect(logged()).not.toContain(tokenOf(order.id));
  });

  it('covers every ready eSIM of the order, and sends the later ones apart', async () => {
    const order = await sold({ quantity: 3, issued: 2 });
    const [first, second, third] = order.units as [string, string, string];
    expect(await delivery.deliver(second)).toBe('SENT');
    expect(await delivery.deliver(first)).toBe('ALREADY_SENT');
    expect(await statuses(order.units)).toEqual(['DELIVERED', 'DELIVERED', 'PENDING']);
    expect((await orderOf(order.id)).status).toBe('PARTIALLY_DELIVERED');
    expect(await events('order.fulfilled')).toEqual([]);

    await issue(third);
    expect(await delivery.deliver(third)).toBe('SENT');
    const mails = await mocks.mails();
    expect(mails.map(({ text }) => text.match(/(\d+) eSIMs? (is|are) ready/)![0])).toEqual([
      '2 eSIMs are ready',
      '1 eSIM is ready',
    ]);
    for (const { text } of mails) expect(text).toContain(linkOf(order.id));
    expect((await orderOf(order.id)).status).toBe('DELIVERED');
    expect(await events('order.fulfilled')).toEqual([order.id]);
  });

  it.each(['NO_BUYER_EMAIL', 'DELIVERY_FAILED'])(
    'settles %s once no ready eSIM is left',
    async (attentionReason) => {
      const order = await sold({ quantity: 2, issued: 1 });
      // Another worker gives up while this one is sending.
      const flag = () =>
        db.order.update({
          where: { id: order.id },
          data: { status: 'NEEDS_ATTENTION', attentionReason },
        });
      whileSending(async () => {
        await flag();
        await issue(order.units[1]!);
      });
      expect(await delivery.deliver(order.unitId)).toBe('SENT');
      expect(await orderOf(order.id)).toMatchObject({ attentionReason });

      await db.order.update({ where: { id: order.id }, data: { attentionReason: null } });
      whileSending(flag);
      expect(await delivery.deliver(order.units[1]!)).toBe('SENT');
      expect(await orderOf(order.id)).toMatchObject({ status: 'DELIVERED', attentionReason: null });
    },
  );

  it('runs from the esim.issued jobs of an order, with one email', async () => {
    const order = await sold({ quantity: 3 });
    await db.outboxEvent.createMany({
      data: order.units.map((entityId) => ({ type: 'esim.issued', entityId })),
    });
    await runJobs();
    expect(await mocks.mails()).toHaveLength(1);
    expect(await statuses(order.units)).toEqual(['DELIVERED', 'DELIVERED', 'DELIVERED']);
    expect(fulfilled).toEqual([order.id]);
  });

  it.each<[string, { status?: UnitStatus; deliveryHold?: boolean }]>([
    ['on hold', { deliveryHold: true }],
    ['refunded', { status: 'REFUNDED' }],
    ['cancelled', { status: 'CANCELLED' }],
    ['not issued yet', { status: 'PURCHASING' }],
  ])('sends nothing for a unit %s', async (_, data) => {
    const order = await sold();
    await setUnit(order.unitId, data);
    expect(await delivery.deliver(order.unitId)).toBe('HELD');
    expect(await mocks.mails()).toEqual([]);
    expect(await attemptsOf(order.unitId)).toEqual([]);
  });

  it('asks staff to send the link when the marketplace hides the email', async () => {
    const order = await sold({ channel: 'SHOPEE', buyerEmail: null });
    expect(await delivery.deliver(order.unitId)).toBe('NO_EMAIL');
    expect(await delivery.deliver(order.unitId)).toBe('NO_EMAIL');
    expect(await orderOf(order.id)).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attentionReason: 'NO_BUYER_EMAIL',
    });
    expect(await statuses(order.units)).toEqual(['ISSUED']);
    expect(await attemptsOf(order.unitId)).toEqual([]);
    expect(await mocks.mails()).toEqual([]);
  });

  it('marks a failed send with a code, and leaves the units to try again', async () => {
    const order = await sold({ quantity: 2 });
    await mocks.scenario('mail', 'fail');
    await expect(delivery.deliver(order.unitId)).rejects.toThrow('MAIL_HTTP_500');
    expect(await statuses(order.units)).toEqual(['ISSUED', 'ISSUED']);
    const failed = { status: 'FAILED', sentAt: null, error: 'MAIL_HTTP_500' };
    expect(await db.deliveryAttempt.findMany()).toMatchObject([failed, failed]);
    // At once: a failed attempt doesn't block the next one.
    expect(await delivery.deliver(order.unitId)).toBe('SENT');
    expect(await mocks.mails()).toHaveLength(1);
  });

  it('is tried again by its job when the send fails', async () => {
    const order = await sold();
    await mocks.scenario('mail', 'fail', 2);
    await db.outboxEvent.create({ data: { type: 'esim.issued', entityId: order.unitId } });
    await runJobs();
    expect((await attemptsOf(order.unitId)).map(({ status }) => status)).toEqual([
      'FAILED',
      'FAILED',
      'SENT',
    ]);
    expect(await mocks.mails()).toHaveLength(1);
  });

  it('records a code, and no address, when the mail service is away', async () => {
    const order = await sold();
    const url = process.env.MAIL_URL!;
    vi.stubEnv('MAIL_URL', 'http://127.0.0.1:1/mail');
    const other = await startTestWorker({ without: [FulfilledHandler, FinanceHandler] });
    try {
      await expect(other.app.get(DeliveryService).deliver(order.unitId)).rejects.toThrow(
        /^MAIL_UNREACHABLE$/,
      );
    } finally {
      await other.close();
      vi.stubEnv('MAIL_URL', url);
    }
    expect(await attemptsOf(order.unitId)).toMatchObject([{ error: 'MAIL_UNREACHABLE' }]);
  });

  it('gives up on a mail service that does not answer, and records that', async () => {
    const order = await sold();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort(
      new DOMException('Timed out', 'TimeoutError'),
    ));
    await expect(delivery.deliver(order.unitId)).rejects.toThrow(/^MAIL_TIMEOUT$/);
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(await attemptsOf(order.unitId)).toMatchObject([{ error: 'MAIL_TIMEOUT' }]);
  });

  it('sends one email when two workers run at once', async () => {
    const order = await sold({ quantity: 2 });
    const results = await Promise.allSettled(order.units.map((id) => delivery.deliver(id)));
    const outcomes = results.map((result) =>
      result.status === 'fulfilled' ? result.value : (result.reason as Error).constructor.name,
    );
    expect(outcomes.filter((outcome) => outcome === 'SENT')).toHaveLength(1);
    expect(['RetryLater', 'ALREADY_SENT']).toContain(outcomes.find((o) => o !== 'SENT'));
    expect(await mocks.mails()).toHaveLength(1);
  });

  it('waits while another worker sends, and takes over after 2 minutes', async () => {
    const order = await sold();
    await db.deliveryAttempt.create({
      data: { unitId: order.unitId, medium: 'EMAIL', createdAt: new Date(now) },
    });
    later(2 * MINUTE - 1000);
    await expect(delivery.deliver(order.unitId)).rejects.toThrow(RetryLater);
    expect(await mocks.mails()).toEqual([]);

    later(2000);
    expect(await delivery.deliver(order.unitId)).toBe('SENT');
    expect(await attemptsOf(order.unitId)).toMatchObject([
      { status: 'FAILED', error: 'TAKEN_OVER' },
      { status: 'SENT' },
    ]);
    expect((await mocks.mails())[0]!.text).toContain(linkOf(order.id));
  });

  it('counts once when the first worker finishes after being taken over', async () => {
    const order = await sold();
    let takeover: unknown;
    whileSending(async () => {
      later(3 * MINUTE);
      takeover = await delivery.deliver(order.unitId);
    });
    expect(await delivery.deliver(order.unitId)).toBe('SENT');
    expect(takeover).toBe('SENT');
    expect(await events('order.fulfilled')).toEqual([order.id]);
    expect(await statuses(order.units)).toEqual(['DELIVERED']);
    expect((await orderOf(order.id)).status).toBe('DELIVERED');
  });

  it('does not let an eSIM that became ready during a send go out twice', async () => {
    const order = await sold({ quantity: 2, issued: 1 });
    const [first, second] = order.units as [string, string];
    let during: unknown;
    whileSending(async () => {
      await issue(second);
      during = await delivery.deliver(second).catch((error: unknown) => error);
    });
    expect(await delivery.deliver(first)).toBe('SENT');
    expect(during).toBeInstanceOf(RetryLater);
    expect(await delivery.deliver(second)).toBe('SENT');
    expect(await mocks.mails()).toHaveLength(2);
  });

  it.each<[string, { status?: UnitStatus; deliveryHold?: boolean }, string[]]>([
    ['put on hold', { deliveryHold: true }, []],
    ['refunded', { status: 'REFUNDED', deliveryHold: true }, ['fulfilled']],
  ])('does not mark a unit %s during the send as delivered', async (_, data, event) => {
    const order = await sold({ quantity: 2 });
    const [first, second] = order.units as [string, string];
    whileSending(() => setUnit(second, data));
    expect(await delivery.deliver(first)).toBe('SENT');
    expect(await statuses(order.units)).toEqual(['DELIVERED', data.status ?? 'ISSUED']);
    expect(await events('order.fulfilled')).toEqual(event.length ? [order.id] : []);
  });

  it('takes as many statements for 20 units as for 1', async () => {
    const run = async (quantity: number) => {
      const order = await sold({ quantity });
      return (await countQueries(() => delivery.deliver(order.unitId))).count;
    };
    expect(await run(20)).toBe(await run(1));
  });
});

describe('a send that keeps failing', () => {
  const HOUR = 60 * MINUTE;
  const fail = (code: number) =>
    vi.spyOn(worker.app.get(Mailer), 'send').mockRejectedValue(new MailError(`MAIL_HTTP_${code}`));
  const sweep = async (unitIds: string[]) => {
    await db.$executeRaw`
      UPDATE "EsimUnit" SET "updatedAt" = now() - interval '6 minutes'
      WHERE id = ANY(${unitIds}::uuid[])`;
    await db.$executeRaw`UPDATE "DeliveryAttempt" SET "updatedAt" = now() - interval '6 minutes'`;
    await db.outboxEvent.deleteMany();
    now = Date.now();
    await worker.app.get(Sweeper).runOnce();
    return events('esim.issued');
  };
  const flagged = { status: 'NEEDS_ATTENTION', attentionReason: 'DELIVERY_FAILED' };

  it.each([400, 404, 422])('gives up at once on HTTP %d, and tells staff', async (code) => {
    const order = await sold({ quantity: 2 });
    const send = fail(code);
    await expect(delivery.deliver(order.unitId)).rejects.toThrow(UnrecoverableError);
    expect(await orderOf(order.id)).toMatchObject(flagged);
    expect(await statuses(order.units)).toEqual(['ISSUED', 'ISSUED']);
    // The job of another unit of the order doesn't try again.
    expect(await delivery.deliver(order.units[1]!)).toBe('HELD');
    expect(send).toHaveBeenCalledTimes(1);
    expect(await sweep(order.units)).toEqual([]);
  });

  it('ends the job without further tries', async () => {
    const order = await sold();
    const send = fail(400);
    await db.outboxEvent.create({ data: { type: 'esim.issued', entityId: order.unitId } });
    await worker.runAllJobs();
    expect(send).toHaveBeenCalledTimes(1);
    expect(await worker.failedJobs()).toMatchObject([{ reason: 'MAIL_HTTP_400' }]);
  });

  it.each([408, 429, 500, 302])('goes on trying on HTTP %d for 24 hours', async (code) => {
    const order = await sold();
    fail(code);
    const failOnce = () => delivery.deliver(order.unitId).catch((error: unknown) => error);
    expect(await failOnce()).toBeInstanceOf(MailError);
    later(24 * HOUR - 1000);
    expect(await failOnce()).toBeInstanceOf(MailError);
    expect((await orderOf(order.id)).attentionReason).toBeNull();
    expect(await sweep([order.unitId])).toEqual([order.unitId]);

    now = Date.now() + 24 * HOUR;
    expect(await failOnce()).toBeInstanceOf(UnrecoverableError);
    expect(await orderOf(order.id)).toMatchObject(flagged);
    expect(await sweep([order.unitId])).toEqual([]);
  });

  it('counts the 24 hours from the first try after the last email that was sent', async () => {
    const order = await sold();
    fail(500);
    await expect(delivery.deliver(order.unitId)).rejects.toThrow(MailError);
    vi.mocked(worker.app.get(Mailer).send).mockRestore();
    later(MINUTE);
    // Sent, but the unit stays issued.
    whileSending(() => setUnit(order.unitId, { deliveryHold: true }));
    expect(await delivery.deliver(order.unitId)).toBe('SENT');
    await setUnit(order.unitId, { deliveryHold: false });
    later(25 * HOUR);
    fail(500);
    await expect(delivery.deliver(order.unitId)).rejects.toThrow(MailError);
    expect((await orderOf(order.id)).attentionReason).toBeNull();
  });

  it('does not flag a unit that was put on hold during the send', async () => {
    const order = await sold();
    vi.spyOn(worker.app.get(Mailer), 'send').mockImplementationOnce(async () => {
      await setUnit(order.unitId, { deliveryHold: true });
      throw new MailError('MAIL_HTTP_400');
    });
    await expect(delivery.deliver(order.unitId)).rejects.toThrow(MailError);
    expect((await orderOf(order.id)).attentionReason).toBeNull();
  });

  it('starts again when the marketplace reports another address', async () => {
    const { order, orderId, units, intake } = await soldThroughIntake({ buyerEmail: BUYER });
    const send = fail(400);
    await expect(delivery.deliver(units[0]!)).rejects.toThrow(UnrecoverableError);
    send.mockRestore();
    // The same address again changes nothing.
    await intake.upsert(order);
    expect((await orderOf(orderId)).attentionReason).toBe('DELIVERY_FAILED');

    later(25 * HOUR);
    await intake.upsert({ ...order, buyerEmail: 'new@example.com' });
    expect(await orderOf(orderId)).toMatchObject({
      status: 'PROCESSING',
      attentionReason: null,
      buyerEmail: 'new@example.com',
    });
    expect(await events('esim.issued')).toEqual(units.slice(0, 2).sort());
    // The new address has its own 24 hours.
    const again = fail(500);
    await expect(delivery.deliver(units[0]!)).rejects.toThrow(MailError);
    expect((await orderOf(orderId)).attentionReason).toBeNull();
    again.mockRestore();
    await runJobs();
    expect(await mocks.mails()).toMatchObject([{ to: 'new@example.com' }]);
  });
});

describe('a cancellation', () => {
  it('hides the QR codes of delivered eSIMs', async () => {
    const { order, orderId, units, intake } = await soldThroughIntake({ buyerEmail: BUYER });
    await delivery.deliver(units[0]!);
    await intake.upsert({ ...order, paymentState: 'CANCELLED' });
    // The third, which nothing was bought for, is cancelled.
    expect(await statuses(units)).toEqual(['DELIVERED', 'DELIVERED', 'CANCELLED']);
    expect(await db.esimUnit.count({ where: { id: { in: units }, deliveryHold: true } })).toBe(2);
    expect(await orderOf(orderId)).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attentionReason: 'CANCELLED_AFTER_PURCHASE',
    });
    const response = await page(tokenOf(orderId));
    expect(response.body.items[0].units.slice(0, 2)).toEqual([
      { status: 'on_hold', qrCode: null },
      { status: 'on_hold', qrCode: null },
    ]);
  });

  it.each([
    ['NO_BUYER_EMAIL', null],
    ['DELIVERY_FAILED', BUYER],
  ])('removes %s, as nothing is left to deliver', async (reason, buyerEmail) => {
    const { order, orderId, units, intake } = await soldThroughIntake({ buyerEmail });
    vi.spyOn(worker.app.get(Mailer), 'send').mockRejectedValue(new MailError('MAIL_HTTP_400'));
    await delivery.deliver(units[0]!).catch(() => {});
    expect((await orderOf(orderId)).attentionReason).toBe(reason);
    await intake.upsert({ ...order, paymentState: 'CANCELLED' });
    expect((await orderOf(orderId)).attentionReason).toBe('CANCELLED_AFTER_PURCHASE');
  });
});

describe('an item whose SKU was unknown', () => {
  it('is shown as preparing, and keeps the order from being fulfilled until it is delivered', async () => {
    const order = await sold();
    const item = await db.orderItem.create({
      data: {
        orderId: order.id,
        externalLineId: '2',
        sku: 'UNKNOWN',
        titleSnapshot: 'Unknown item',
        unitPriceMyr: '10',
        quantity: 2,
      },
    });
    await delivery.deliver(order.unitId);
    expect(await events('order.fulfilled')).toEqual([]);
    const preparing = { status: 'preparing', qrCode: null };
    expect((await page(tokenOf(order.id))).body.items[1]).toEqual({
      title: 'Unknown item',
      units: [preparing, preparing],
    });

    // Staff add the units one by one.
    const add = async (unitIndex: number) => {
      const { id } = await db.esimUnit.create({ data: { orderItemId: item.id, unitIndex } });
      await issue(id);
      return id;
    };
    const first = await add(1);
    expect((await page(tokenOf(order.id))).body.items[1].units).toEqual([
      { status: 'ready', qrCode: qrCodeOf(first) },
      preparing,
    ]);
    await delivery.deliver(first);
    expect(await events('order.fulfilled')).toEqual([]);
    await delivery.deliver(await add(2));
    expect(await events('order.fulfilled')).toEqual([order.id]);
  });
});

it('shows a cancelled item without eSIMs as cancelled, and does not wait for it', async () => {
  const order = await sold();
  await db.orderItem.create({
    data: {
      orderId: order.id,
      externalLineId: '2',
      sku: 'UNKNOWN',
      titleSnapshot: 'Unknown item',
      unitPriceMyr: '10',
      quantity: 1,
      cancelledAt: new Date(),
    },
  });
  await delivery.deliver(order.unitId);
  expect(await events('order.fulfilled')).toEqual([order.id]);
  expect((await page(tokenOf(order.id))).body.items[1].units).toEqual([
    { status: 'cancelled', qrCode: null },
  ]);
});

describe('order.fulfilled', () => {
  it.each(['ISSUED', 'PURCHASING', 'FAILED'] as const)(
    'does not wait for a held unit of a cancelled item that is %s',
    async (status) => {
      const order = await sold();
      const item = await db.orderItem.create({
        data: {
          orderId: order.id,
          externalLineId: '2',
          sku: 'TEST-SKU',
          productId: order.item.productId,
          titleSnapshot: 'Cancelled after it was bought',
          unitPriceMyr: '10',
          quantity: 1,
          cancelledAt: new Date(),
        },
      });
      await db.esimUnit.create({
        data: { orderItemId: item.id, unitIndex: 1, status, deliveryHold: true },
      });
      await delivery.deliver(order.unitId);
      expect(await events('order.fulfilled')).toEqual([order.id]);
    },
  );

  it('is added once, also when a unit has to be delivered again', async () => {
    const order = await sold();
    await delivery.deliver(order.unitId);
    await setUnit(order.unitId, { status: 'ISSUED' });
    await delivery.deliver(order.unitId);
    expect(await events('order.fulfilled')).toEqual([order.id]);
  });
});

describe('blank buyer details', () => {
  it.each(['SHOPEE', 'LAZADA', 'WEBSITE'] as const)('of a %s order are stored as null', async (channel) => {
    const listing = await createListing(db, { channel });
    const intake = testApp.app.get(OrderIntakeService);
    const order = orderFor(listing.variations[0]!.sku, { channel, buyerName: '  ', buyerEmail: '' });
    const { orderId } = await intake.upsert(order);
    // A repeat of the same is the same order.
    await intake.upsert(order);
    expect(await orderOf(orderId)).toMatchObject({ buyerName: null, buyerEmail: null });
  });
});

describe('a buyer email that arrives later', () => {
  it('clears the flag, and delivers the ready eSIMs', async () => {
    const { order, orderId, units, intake } = await soldThroughIntake({ buyerEmail: null });
    expect(await delivery.deliver(units[0]!)).toBe('NO_EMAIL');

    await intake.upsert({ ...order, buyerEmail: BUYER });
    expect(await orderOf(orderId)).toMatchObject({
      status: 'PROCESSING',
      attentionReason: null,
      buyerEmail: BUYER,
    });
    expect(await events('esim.issued')).toEqual(units.slice(0, 2).sort());

    // A repeat adds nothing.
    await intake.upsert({ ...order, buyerEmail: BUYER });
    expect(await events('esim.issued')).toHaveLength(2);
    await runJobs();
    expect(await mocks.mails()).toHaveLength(1);
    expect(await statuses(units)).toEqual(['DELIVERED', 'DELIVERED', 'PENDING']);
  });
});

describe('the sweep', () => {
  const age = (unitIds: string[]) => db.$executeRaw`
    UPDATE "EsimUnit" SET "updatedAt" = now() - interval '6 minutes'
    WHERE id = ANY(${unitIds}::uuid[])`;

  it('brings back ready units that nothing delivered, and no others', async () => {
    const stuck = await sold();
    const fresh = await sold();
    const held = await sold();
    await setUnit(held.unitId, { deliveryHold: true });
    const noEmail = await sold({ buyerEmail: null });
    const delivered = await sold();
    await delivery.deliver(delivered.unitId);
    const failedLately = await sold();
    await db.deliveryAttempt.create({
      data: { unitId: failedLately.unitId, medium: 'EMAIL', status: 'FAILED' },
    });
    await db.outboxEvent.deleteMany();
    await age([stuck, held, noEmail, delivered, failedLately].map((order) => order.unitId));
    now = Date.now();

    await worker.app.get(Sweeper).runOnce();
    expect(await events('esim.issued')).toEqual([stuck.unitId]);
    expect(await events('esim.issued')).not.toContain(fresh.unitId);
  });
});

describe('GET /v1/order-page/:token', () => {
  async function openPage(orderId: string) {
    await worker.app.get(OrderPageLinks).create(orderId);
    return page(tokenOf(orderId));
  }

  it('takes a query string that could not be decoded', async () => {
    const order = await sold();
    await worker.app.get(OrderPageLinks).create(order.id);
    expect((await page(`${tokenOf(order.id)}?x=50%`)).status).toBe(200);
  });

  it('reads everything in one statement, so that it all fits together', async () => {
    const order = await sold({ quantity: 2 });
    await worker.app.get(OrderPageLinks).create(order.id);
    const { result, count } = await countQueries(async () => page(tokenOf(order.id)));
    expect(result.status).toBe(200);
    expect(count).toBe(1);
  });

  it('keeps the links from before orders had a version', async () => {
    const order = await sold();
    // As it was made then.
    expect((await orderOf(order.id)).pageLinkVersion).toBe(0);
    expect((await openPage(order.id)).status).toBe(200);
  });

  it('gives back the link that the email has', async () => {
    const order = await sold();
    expect(await worker.app.get(OrderPageLinks).create(order.id)).toBe(linkOf(order.id));
    expect(await worker.app.get(OrderPageLinks).create(order.id)).toBe(linkOf(order.id));
  });

  it('shows the QR code of ready units, and nothing internal', async () => {
    const order = await sold({ quantity: 7, issued: 4 });
    const [ready, delivered, held, refunded, cancelled, failed, waiting] = order.units as string[];
    await setUnit(delivered!, { status: 'DELIVERED' });
    await setUnit(held!, { deliveryHold: true });
    await setUnit(refunded!, { status: 'REFUNDED', deliveryHold: true });
    await setUnit(cancelled!, { status: 'CANCELLED' });
    await setUnit(failed!, { status: 'FAILED' });
    expect(waiting).toBeDefined();

    const response = await openPage(order.id);
    expect(response.status).toBe(200);
    expect(response.headers).toMatchObject({
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    });
    expect(response.body).toEqual({
      items: [
        {
          title: 'China 1GB/day, 4 days',
          units: [
            { status: 'ready', qrCode: qrCodeOf(ready!) },
            { status: 'ready', qrCode: qrCodeOf(delivered!) },
            { status: 'on_hold', qrCode: null },
            { status: 'refunded', qrCode: null },
            { status: 'cancelled', qrCode: null },
            { status: 'preparing', qrCode: null },
            { status: 'preparing', qrCode: null },
          ],
        },
      ],
    });
  });

  it('hides a QR code whose purchase did not succeed', async () => {
    const order = await sold();
    await db.esimPurchase.updateMany({ data: { status: 'SURPLUS' } });
    expect((await openPage(order.id)).body.items[0].units).toEqual([
      { status: 'ready', qrCode: null },
    ]);
  });

  it.each([
    ['unknown', 'A'.repeat(43)],
    ['too short', 'abc'],
    ['too long', 'A'.repeat(200)],
    ['of other characters', `${'A'.repeat(42)}.`],
    ['badly encoded', '%zz'],
  ])('answers 404 for a token that is %s', async (_, token) => {
    const order = await sold();
    await worker.app.get(OrderPageLinks).create(order.id);
    const response = await page(token);
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ code: expect.any(String), message: expect.any(String) });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('marks a 404 as private too', async () => {
    const response = await page('A'.repeat(43));
    expect(response.body).toEqual({ code: 'ORDER_NOT_FOUND', message: 'No such order' });
    expect(response.headers).toMatchObject({
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    });
  });

  it('takes as many statements for 20 units as for 1', async () => {
    const run = async (quantity: number) => {
      const order = await sold({ quantity });
      await worker.app.get(OrderPageLinks).create(order.id);
      const { result, count } = await countQueries(async () => page(tokenOf(order.id)));
      expect(result.body.items[0].units).toHaveLength(quantity);
      return count;
    };
    expect(await run(20)).toBe(await run(1));
  });
});
