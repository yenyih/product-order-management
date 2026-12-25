import { createServer, type Server } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { money, toText } from '@esim/domain';
import { Logger } from '@nestjs/common';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { PrismaService } from '../src/db/prisma.service.js';
import { FinanceService } from '../src/finance/finance.service.js';
import { OutboxWorker } from '../src/outbox/outbox-worker.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { freeHostPort } from './helpers/host-port.js';
import { startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { seedPrices } from './helpers/prices.js';
import { randomFrom } from './helpers/random.js';
import { signIn, type Staff } from './helpers/staff.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

// The real API, worker and mocks, for 20 seconds, with 20 callers at once. TEST_SEED repeats what
// each caller does and in which order. How the calls of different callers meet is up to the machine.

const CALLERS = 20;
const FOR_MS = 20_000;
const SEED = Number(process.env.TEST_SEED ?? Date.now() % 2 ** 32);
const LOCK_ERROR = /deadlock|lock timeout|could not serialize|40P01|40001|55P03/i;

let testApp: TestApp;
let db: PrismaService;
let baseUrl: string;
let mocks: TestProviderMock;
let worker: TestWorker;
let admin: Staff;
let finance: Staff;
let doubler: Server;
const logged: string[] = [];

/** Passes each webhook on twice at once, and a third time a little later. */
function startDoubler(port: number): Promise<Server> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const send = async () => {
        const headers = Object.fromEntries(
          ['content-type', 'authorization'].flatMap((name) => {
            const value = request.headers[name];
            return typeof value === 'string' ? [[name, value]] : [];
          }),
        );
        const reply = await fetch(`${baseUrl}${request.url}`, {
          method: 'POST',
          headers,
          body: Buffer.concat(chunks),
        });
        return { status: reply.status, body: await reply.text() };
      };
      const twice = Promise.all([send(), send()]);
      void twice.then(
        ([{ status, body }, again]) => {
          note('webhook', status);
          note('webhook', again.status);
          response.writeHead(status).end(body);
          void sleep(300).then(send).then((late) => note('webhook', late.status), () => {});
        },
        () => response.writeHead(502).end(),
      );
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

beforeAll(async () => {
  const [port, doublerPort] = [await freeHostPort(), await freeHostPort()];
  baseUrl = `http://127.0.0.1:${port}`;
  const hooks = `http://127.0.0.1:${doublerPort}/webhooks`;
  doubler = await startDoubler(doublerPort);
  mocks = await startTestProvider({
    webhookUrl: `${hooks}/provider`,
    webhookDelayMs: 5,
    shopee: { pushUrl: `${hooks}/shopee` },
    lazada: { pushUrl: `${hooks}/lazada` },
  });
  testApp = await startTestApp({ SHOPEE_PUSH_URL: `${hooks}/shopee` });
  await testApp.app.listen(port, '127.0.0.1');
  db = testApp.db;
  await seedPrices(db);
  admin = await signIn(testApp.app, db, 'ADMIN');
  finance = await signIn(testApp.app, db, 'FINANCE');
  for (const level of ['warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((arg) => (arg instanceof Error ? arg.message : JSON.stringify(arg))).join(' '));
    });
  }
  worker = await startTestWorker();
  worker.app.get(OutboxWorker).start();
});

afterAll(async () => {
  await worker?.close();
  await mocks?.close();
  doubler?.closeAllConnections();
  doubler?.close();
  await testApp?.close();
  vi.restoreAllMocks();
});

// ------------------------------------------------------------------ What the callers do

/** How often each answer came, as "refund 200". */
const answers = new Map<string, number>();
const note = (what: string, answer: number | string) =>
  answers.set(`${what} ${answer}`, (answers.get(`${what} ${answer}`) ?? 0) + 1);

/** Any answer that no one should get. */
const wrong: string[] = [];
type Reply = { status: number; body: Record<string, unknown> };
function expected(what: string, { status, body }: Reply, allowed: number[]): Reply {
  note(what, status === 409 ? `409 ${body.code}` : status);
  if (!allowed.includes(status)) wrong.push(`${what}: ${status} ${JSON.stringify(body)}`);
  return { status, body };
}

async function website(method: 'GET' | 'POST', path: string, body?: object): Promise<Reply> {
  const reply = await fetch(`${baseUrl}/v1/${path}`, {
    method,
    headers: { 'x-api-key': process.env.WEBSITE_API_KEY!, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return { status: reply.status, body: (await reply.json()) as Record<string, unknown> };
}

interface Unit {
  id: string;
  status: string;
}
interface Placed {
  orderId: string;
  units: Unit[];
}
type Random = ReturnType<typeof randomFrom>;
/** One caller, with numbers of its own. */
interface Caller extends Random {
  name: string;
  count: number;
  placed: Placed[];
}
const websiteOrders = new Set<string>();
const marketplaceOrders = new Set<string>();
let skus: { WEBSITE: string[]; SHOPEE: string[]; LAZADA: string[] };
let priced: { productId: string; near: string[] }[];

const PRICE = '40.00';

async function unitsOf(orderId: string): Promise<Unit[]> {
  const { status, body } = await website('GET', `orders/${orderId}`);
  if (status !== 200) throw new Error(`Reading order ${orderId}: ${status} ${JSON.stringify(body)}`);
  return (body.items as { units: Unit[] }[]).flatMap(({ units }) => units);
}

/** The website sends its order twice at once, as after a time-out. */
async function order(caller: Caller, isSingle = false): Promise<Placed> {
  const orderId = `${caller.name}-${++caller.count}`;
  const items = Array.from({ length: isSingle ? 1 : caller.pick([1, 1, 2]) }, (_, index) => ({
    lineId: `${index + 1}`,
    sku: caller.pick(skus.WEBSITE),
    quantity: isSingle ? 1 : caller.pick([1, 1, 2]),
    unitPriceMyr: PRICE,
  }));
  const body = { orderId, buyerEmail: `${orderId}@example.com`, paidAt: new Date().toISOString(), items };
  websiteOrders.add(orderId);
  const replies = await Promise.all([website('POST', 'orders', body), website('POST', 'orders', body)]);
  replies.forEach((reply) => expected('order', reply, [200, 201]));
  const made = replies.filter(({ status }) => status === 201).length;
  if (made !== 1) wrong.push(`order ${orderId} was made ${made} times`);
  const placed = { orderId, units: await unitsOf(orderId) };
  caller.placed.push(placed);
  return placed;
}

/** The website asks twice at once for some units, and two admins approve that at once. */
async function refund(caller: Caller, { orderId, units }: Placed): Promise<void> {
  const unitIds = units.slice(0, caller.pick([1, units.length])).map(({ id }) => id);
  const body = { requestKey: `${orderId}-${++caller.count}`, reason: 'Trip cancelled', unitIds };
  const ask = () => website('POST', `orders/${orderId}/refunds`, body);
  const [asked] = (await Promise.all([ask(), ask()])).map((reply) => expected('refund', reply, [200, 409]));
  if (asked!.status !== 200) return;
  const { id } = asked!.body as { id: string };
  expected('usage check', await admin.post(`/admin/refunds/${id}/check-usage`, {}), [200, 409]);
  const lines = unitIds.map((unitId) => ({ unitId, buyerRefundMyr: PRICE }));
  const approve = () => admin.post(`/admin/refunds/${id}/approve`, { lines, usageUnknown: true });
  const approved = (await Promise.all([approve(), approve()])).map((reply) =>
    expected('approval', reply, [200, 409]),
  );
  if (!approved.some(({ status }) => status === 200)) return;
  const payment = { paymentReference: `BANK-${id}` };
  expected('payment', await finance.post(`/admin/refunds/${id}/buyer-refunded`, payment), [200]);
}

async function refundDelivered(caller: Caller): Promise<void> {
  // One unit: when several come apart, a message about one waits 15 s for that about the other.
  const placed = await order(caller, true);
  await vi.waitFor(
    async () => {
      const units = await unitsOf(placed.orderId);
      expect(units.every(({ status }) => status === 'DELIVERED')).toBe(true);
    },
    { timeout: 60_000, interval: 100 },
  );
  await refund(caller, placed);
  note('refund of', 'delivered units');
}

/** Before the eSIMs are there, as far as they aren't. */
async function refundAtOnce(caller: Caller): Promise<void> {
  await refund(caller, await order(caller));
}

async function marketplaceOrder(caller: Caller): Promise<void> {
  const channel = caller.pick(['shopee', 'lazada'] as const);
  const sku = caller.pick(skus[channel === 'shopee' ? 'SHOPEE' : 'LAZADA']);
  const id = await mocks.marketplace(channel, 'create', {
    items: [{ sku, quantity: caller.pick([1, 2]), price: PRICE }],
    buyerEmail: `${caller.name}@example.com`,
  });
  marketplaceOrders.add(`${channel.toUpperCase()} ${id}`);
  note('marketplace order', channel);
}

/** Two sets of prices for the same products at once, in opposite orders. */
async function editPrices(caller: Caller): Promise<void> {
  const channel = caller.pick(['SHOPEE', 'LAZADA', 'WEBSITE'] as const);
  const change = () => priced.map(({ productId, near }) => ({ productId, overrideMyr: caller.pick(near) }));
  const save = (changes: object[]) =>
    admin.put('/admin/prices', { channel, changes, confirmBelowCost: true });
  const replies = await Promise.all([save(change()), save(change().reverse())]);
  // 503 says that too many wait for their turn. Nothing was changed then.
  replies.forEach((reply) => expected('prices', reply, [200, 503]));
}

async function refundEarlier(caller: Caller): Promise<void> {
  if (caller.placed.length > 0) await refund(caller, caller.pick(caller.placed));
}

/** Each is done by four callers first, so that none of them is left to chance. */
const CERTAIN: ((caller: Caller) => Promise<unknown>)[] = [
  (caller) => order(caller),
  editPrices,
  refundDelivered,
  refundAtOnce,
  marketplaceOrder,
];
const MIXED = [...CERTAIN, CERTAIN[0]!, marketplaceOrder, editPrices, refundEarlier, refundEarlier];

async function call(caller: Caller, first: (caller: Caller) => Promise<unknown>, until: number) {
  await first(caller);
  const next = async (): Promise<void> => {
    if (performance.now() >= until) return;
    await caller.pick(MIXED)(caller);
    return next();
  };
  await next();
}

// ------------------------------------------------------------------ Afterwards

/** Until nothing is left to do about orders. */
const quiet = () =>
  vi.waitFor(
    async () => {
      const unpublished = await db.outboxEvent.count({ where: { publishedAt: null } });
      const counts = await Promise.all(
        worker.queues.all
          // Prices wait for minutes when two jobs meet at one listing.
          .filter(({ name }) => name !== 'prices')
          .map(async (queue) => ({ [queue.name]: await queue.getJobCountByTypes('waiting', 'active', 'delayed') })),
      );
      const open = counts.filter((count) => Object.values(count)[0]! > 0);
      const events = await db.inboundEvent.count({ where: { processedAt: null } });
      expect({ unpublished, open, events }).toEqual({ unpublished: 0, open: [], events: 0 });
    },
    { timeout: 90_000, interval: 500 },
  );

const financeRows = () =>
  db.orderItemFinance.findMany({
    omit: { id: true, computedAt: true, createdAt: true, updatedAt: true },
    orderBy: { orderItemId: 'asc' },
  });

it(
  'stays right while orders, repeated webhooks, refunds and price edits meet',
  { timeout: 180_000 },
  async () => {
    console.log(`TEST_SEED=${SEED}`);
    const variations = await db.listingVariation.findMany({
      where: { active: true },
      select: { sku: true, channel: true },
      orderBy: { sku: 'asc' },
    });
    const skusOf = (channel: string) =>
      variations.filter((each) => each.channel === channel).map(({ sku }) => sku);
    skus = { WEBSITE: skusOf('WEBSITE'), SHOPEE: skusOf('SHOPEE'), LAZADA: skusOf('LAZADA') };
    // Two of each listing, so that every edit locks many listings.
    const products = await db.$queryRaw<{ id: string; netPriceUsd: string }[]>`
      SELECT p.id, p."netPriceUsd"::text FROM (
        SELECT "productId", row_number() OVER (PARTITION BY "listingId" ORDER BY sku) AS place
        FROM "ListingVariation" WHERE active AND channel = 'SHOPEE') v
      JOIN "ProviderProduct" p ON p.id = v."productId" WHERE place <= 2 ORDER BY p.id`;
    expect(products.length).toBeGreaterThan(10);
    // Close to the default, so that no limit of a listing is in the way.
    priced = products.map(({ id, netPriceUsd }) => ({
      productId: id,
      near: ['5.99', '6.00', '6.01'].map((times) => toText(money(netPriceUsd).times(times))),
    }));

    const until = performance.now() + FOR_MS;
    await Promise.all(
      Array.from({ length: CALLERS }, (_, index) =>
        call(
          { ...randomFrom(SEED + index), name: `C${index}`, count: 0, placed: [] },
          CERTAIN[index % CERTAIN.length]!,
          until,
        ),
      ),
    );
    await quiet();
    console.log([...answers].sort().map(([answer, count]) => `${answer}: ${count}`).join('\n'));

    if (wrong.length > 0) console.log(`What was logged:\n${[...new Set(logged)].join('\n').slice(0, 5000)}`);
    // No caller and no job was given an error about a lock, or any other that isn't its own.
    expect(wrong).toEqual([]);
    expect(logged.filter((line) => LOCK_ERROR.test(line))).toEqual([]);
    expect((await worker.failedJobs()).filter(({ reason }) => LOCK_ERROR.test(reason))).toEqual([]);
    const webhooks = [...answers.keys()].filter((answer) => answer.startsWith('webhook'));
    expect(webhooks).toEqual(['webhook 200']);

    // Each order is there once, and each was sent more than once.
    const orders = await db.order.findMany({ select: { channel: true, externalOrderId: true } });
    const numbers = orders.map(({ channel, externalOrderId }) =>
      channel === 'WEBSITE' ? externalOrderId : `${channel} ${externalOrderId}`,
    );
    expect(numbers.sort()).toEqual([...websiteOrders, ...marketplaceOrders].sort());

    // One eSIM for each unit, here and at the provider: nothing failed, so nothing was bought again.
    const purchases = await db.esimPurchase.findMany({
      select: { unitId: true, status: true, channelOrderNo: true },
    });
    const live = purchases.filter(({ status }) => !['FAILED', 'SURPLUS', 'CANCELLED'].includes(status));
    expect(new Set(live.map(({ unitId }) => unitId)).size).toBe(live.length);
    expect(purchases.filter(({ status }) => status === 'SURPLUS')).toEqual([]);
    const unitOf = new Map(purchases.map((each) => [each.channelOrderNo, each.unitId]));
    const bought = (await mocks.orders()).map(({ channelOrderNo }) => unitOf.get(channelOrderNo));
    expect(bought).not.toContain(undefined);
    expect(new Set(bought).size).toBe(bought.length);

    // Once refunded, a unit is not delivered any more.
    const [late] = await db.$queryRaw<[{ refunded: number; sent: number; delivered: number; shown: number }]>`
      SELECT count(*)::int AS refunded,
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM "DeliveryAttempt" a
          WHERE a."unitId" = l."unitId" AND a."createdAt" > l."appliedAt"))::int AS sent,
        count(*) FILTER (WHERE u."deliveredAt" > l."appliedAt")::int AS delivered,
        count(*) FILTER (WHERE u.status NOT IN ('REFUNDED', 'CANCELLED'))::int AS shown
      FROM "RefundLine" l JOIN "EsimUnit" u ON u.id = l."unitId"
      WHERE l.active AND l."appliedAt" IS NOT NULL`;
    expect(late).toMatchObject({ sent: 0, delivered: 0, shown: 0 });
    expect(late.refunded).toBeGreaterThan(0);

    // Every change of an order has reached its profit: calculating it all again changes nothing.
    expect(await db.outboxEvent.count({ where: { type: 'finance.stale', handledAt: null } })).toBe(0);
    const before = await financeRows();
    expect(before).toHaveLength(await db.orderItem.count());
    const ids = (await db.order.findMany({ select: { id: true } })).map(({ id }) => id);
    await worker.app.get(FinanceService).recompute(ids);
    expect(await financeRows()).toEqual(before);

    // A deadlock is run again, and so no one sees it. But then two of ours take locks in different
    // orders, which is a mistake.
    const [{ deadlocks }] = await db.$queryRaw<[{ deadlocks: number }]>`
      SELECT deadlocks::int FROM pg_stat_database WHERE datname = current_database()`;
    console.log(`Deadlocks that PostgreSQL ended and we ran again: ${deadlocks}`);
    expect(deadlocks).toBe(0);

    // What no run may be without.
    for (const certain of ['refund of delivered units', 'approval 200', 'prices 200']) {
      expect(answers.get(certain), certain).toBeGreaterThanOrEqual(4);
    }
  },
);
