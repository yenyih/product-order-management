import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import { CatalogueSync } from '../src/catalogue/catalogue-sync.service.js';
import { FetchHandler } from '../src/channels/fetch.handler.js';
import { FulfilledHandler } from '../src/channels/fulfilled.handler.js';
import { MarketplacePoller, POLL_SOURCES } from '../src/channels/poller.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { FinanceHandler } from '../src/finance/finance.handler.js';
import { DeliveryHandler } from '../src/fulfilment/delivery.handler.js';
import { PurchaseHandler } from '../src/fulfilment/purchase.handler.js';
import { ReconcileService } from '../src/fulfilment/reconcile.service.js';
import { Cleanup } from '../src/outbox/cleanup.js';
import { JobConsumer } from '../src/outbox/consumer.js';
import type { OutboxType } from '../src/outbox/events.js';
import { RetryLater } from '../src/outbox/handlers.js';
import { OutboxService } from '../src/outbox/outbox.service.js';
import { OutboxWorker } from '../src/outbox/outbox-worker.js';
import type { JobWorker } from '../src/outbox/queues.js';
import { OutboxRelay } from '../src/outbox/relay.js';
import { Sweeper } from '../src/outbox/sweeper.js';
import { PublishHandler } from '../src/listings/publish.handler.js';
import { PricePushHandler } from '../src/pricing/price-push.handler.js';
import { ValkeyService } from '../src/valkey/valkey.service.js';
import { InboundHandler } from '../src/webhooks/inbound.handler.js';
import { RefundHandler } from '../src/refunds/refund.handler.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { type FreezableProxy, startFreezableProxy } from './helpers/freezable-proxy.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

let testApp: TestApp;
let db: PrismaService;
let valkey: Redis;
/** Rebuilt for each test, so handlers don't leak from one to the next. */
let worker: TestWorker;

beforeAll(async () => {
  testApp = await startTestApp();
  db = testApp.db;
  valkey = new Redis(testApp.valkeyUrl);
});

afterAll(async () => {
  valkey?.disconnect();
  await testApp?.close();
});

beforeEach(async () => {
  await db.$executeRaw`TRUNCATE "OutboxEvent", "InboundEvent"`;
  await valkey.flushdb();
  // It has nobody to ask here, and would log that.
  vi.spyOn(MarketplacePoller.prototype, 'poll').mockResolvedValue(false);
  vi.spyOn(CatalogueSync.prototype, 'runIfDue').mockResolvedValue();
  worker = await startWorker();
});

afterEach(async () => {
  await worker?.close();
  vi.restoreAllMocks();
});

/** The tests use purchase events as samples, with handlers of their own. */
const startWorker = () =>
  startTestWorker({
    without: [
      PurchaseHandler,
      InboundHandler,
      DeliveryHandler,
      FetchHandler,
      FulfilledHandler,
      RefundHandler,
      FinanceHandler,
      PricePushHandler,
      PublishHandler,
    ],
  });
const add = (...entityIds: string[]) => addTyped('purchase.requested', ...entityIds);
const addTyped = (type: OutboxType, ...entityIds: string[]) =>
  db.runInTransaction((tx) =>
    testApp.app.get(OutboxService).add(tx, entityIds.map((entityId) => ({ type, entityId }))),
  );

const numbered = (count: number) => Array.from({ length: count }, (_, index) => `unit-${index}`);
const events = () => db.outboxEvent.findMany({ orderBy: { entityId: 'asc' } });
const unpublished = () => db.outboxEvent.count({ where: { publishedAt: null } });
const waitingJobs = (name = 'purchases') => worker.queues.all.find((q) => q.name === name)!.getWaiting();
const expireClaims = () =>
  db.$executeRaw`UPDATE "OutboxEvent" SET "claimedUntil" = now() - interval '1 second'`;
const muteLogger = (level: 'warn' | 'error') =>
  vi.spyOn(Logger.prototype, level).mockImplementation(() => {});

/** Records what a type's handler was called with. */
const record = (type: OutboxType) => {
  const calls: string[] = [];
  worker.handlers.registerHandler(type, async (entityId) => {
    calls.push(entityId);
  });
  return calls;
};

describe('OutboxService', () => {
  it('leaves no event behind when the transaction rolls back', async () => {
    const failing = db.runInTransaction(async (tx) => {
      await testApp.app.get(OutboxService).add(tx, [{ type: 'order.fetch', entityId: 'a' }]);
      throw new Error('roll back');
    });
    await expect(failing).rejects.toThrow('roll back');
    expect(await events()).toEqual([]);
  });

  it('writes 1, 50 or no events', async () => {
    await add();
    expect(await events()).toEqual([]);

    const one = await countQueries(() => add('first'));
    const fifty = await countQueries(() => add(...numbered(50)));
    expect(fifty.count).toBe(one.count);
    expect(await db.outboxEvent.count()).toBe(51);
  });
});

describe('OutboxRelay', () => {
  it.each<[OutboxType, string]>([
    ['inbound.received', 'orders'],
    ['order.fetch', 'fetches'],
    ['purchase.requested', 'purchases'],
    ['purchase.check', 'lookups'],
    ['esim.issued', 'delivery'],
    ['order.fulfilled', 'delivery'],
    ['listing.prices_changed', 'prices'],
    ['listing.publish_requested', 'prices'],
    ['refund.changed', 'refunds'],
    ['finance.stale', 'settlements'],
  ])('sends %s to %s as a job with the event id', async (type, queue) => {
    await addTyped(type, 'SHOPEE:ORDER:1');
    expect(await worker.relay.runOnce()).toBe(1);

    const [event] = await events();
    expect(event!.publishedAt).not.toBeNull();
    const jobs = await waitingJobs(queue);
    expect(jobs.map(({ id, name, data }) => ({ id, name, data }))).toEqual([
      { id: event!.id, name: type, data: { entityId: 'SHOPEE:ORDER:1' } },
    ]);
    expect(jobs[0]!.opts).toMatchObject({
      attempts: 5,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: { age: 60 * 60 },
      removeOnFail: { age: 7 * 24 * 60 * 60 },
    });
  });

  it('uses the same number of queries for 1 and 50 events, and none in the queue twice', async () => {
    await add('first');
    const one = await countQueries(() => worker.relay.runOnce());
    await add(...numbered(50));
    const fifty = await countQueries(() => worker.relay.runOnce());
    expect([one.result, fifty.result]).toEqual([1, 50]);
    expect(fifty.count).toBe(one.count);
    expect(await waitingJobs()).toHaveLength(51);
    expect(await worker.relay.runOnce()).toBe(0);
  });

  it('takes the oldest events first, up to the limit', async () => {
    await add('a');
    await add('b');
    await add('c');
    expect(await worker.relay.runOnce(2)).toBe(2);
    expect((await events()).map((event) => event.publishedAt !== null)).toEqual([true, true, false]);
  });

  it('publishes each event once when two relays compete', async () => {
    await add(...numbered(150));
    const other = await startWorker();
    try {
      // Stop the first relay after its claim, so the second one runs while it is busy.
      const send = worker.queues.send.bind(worker.queues);
      let resume = () => {};
      const claimed = new Promise<void>((resolve) => {
        vi.spyOn(worker.queues, 'send').mockImplementationOnce(async (batch) => {
          resolve();
          await new Promise<void>((done) => (resume = done));
          await send(batch);
        });
      });
      const first = worker.relay.runOnce();
      await claimed;
      expect(await other.relay.runOnce()).toBe(50);
      expect(await other.relay.runOnce()).toBe(0);
      resume();
      expect(await first).toBe(100);
    } finally {
      await other.close();
    }
    expect(await unpublished()).toBe(0);
    const ids = (await waitingJobs()).map((job) => job.id);
    expect(ids.sort()).toEqual((await events()).map((event) => event.id).sort());
  });

  it('skips events another relay is claiming right now instead of waiting', async () => {
    await add('a');
    await add('b');
    await db.runInTransaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "OutboxEvent" WHERE "entityId" = 'a' FOR UPDATE`;
      expect(await worker.relay.runOnce()).toBe(1);
    });
    expect(await events()).toMatchObject([{ publishedAt: null }, { publishedAt: expect.any(Date) }]);
  });

  it('sends the same job id again when it crashed before marking events published', async () => {
    const calls = record('purchase.requested');
    await add('unit-1');
    // The same state as a crash after addBulk: the job is in Valkey, the event only claimed.
    await db.$executeRaw`
      CREATE FUNCTION crash() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'crashed before marking'; END $$`;
    await db.$executeRaw`
      CREATE TRIGGER crash BEFORE UPDATE OF "publishedAt" ON "OutboxEvent"
      FOR EACH ROW EXECUTE FUNCTION crash()`;
    try {
      await expect(worker.relay.runOnce()).rejects.toThrow('crashed before marking');
    } finally {
      await db.$executeRaw`DROP FUNCTION crash CASCADE`;
    }
    const [event] = await events();
    expect(event).toMatchObject({ publishedAt: null, claimedUntil: expect.any(Date) });
    expect((await waitingJobs()).map((job) => job.id)).toEqual([event!.id]);

    // Another worker leaves it alone until the claim ends.
    const other = await startWorker();
    try {
      expect(await other.relay.runOnce()).toBe(0);
      await expireClaims();
      expect(await other.relay.runOnce()).toBe(1);
    } finally {
      await other.close();
    }
    expect(await unpublished()).toBe(0);
    expect((await waitingJobs()).map((job) => job.id)).toEqual([event!.id]);
    await worker.runAllJobs();
    expect(calls).toEqual(['unit-1']);
  });

  it('never claims an event of a type it does not know', async () => {
    const error = muteLogger('error');
    await db.outboxEvent.create({ data: { type: 'from.the.future', entityId: 'x' } });
    await add('unit-1');
    // The unknown event is older, and still doesn't take a place in the batch.
    expect(await worker.relay.runOnce(1)).toBe(1);
    expect(await worker.relay.runOnce()).toBe(0);
    expect(await events()).toMatchObject([
      { entityId: 'unit-1', publishedAt: expect.any(Date) },
      { entityId: 'x', publishedAt: null, claimedUntil: null },
    ]);
    expect(error).not.toHaveBeenCalled();
  });

  it('reports unpublished events of unknown types', async () => {
    const error = muteLogger('error');
    await add('unit-1');
    await worker.relay.reportUnknownTypes();
    expect(error).not.toHaveBeenCalled();

    await db.outboxEvent.createMany({
      data: ['b.future', 'a.future', 'b.future'].map((type) => ({ type, entityId: 'x' })),
    });
    await worker.relay.reportUnknownTypes();
    expect(error).toHaveBeenCalledExactlyOnceWith('Unknown event types: a.future, b.future');
  });
});

describe('fetching from a marketplace', () => {
  it('does not hold up webhooks, however long it takes', async () => {
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    let waiting = 0;
    worker.handlers.registerHandler('order.fetch', async () => {
      waiting += 1;
      await answered;
    });
    const handled = record('inbound.received');
    await addTyped('order.fetch', ...numbered(20));
    worker.app.get(OutboxWorker).start();
    try {
      // As many as run at once.
      await vi.waitFor(() => expect(waiting).toBe(5), 10_000);
      await addTyped('inbound.received', 'webhook');
      await vi.waitFor(() => expect(handled).toEqual(['webhook']), 10_000);
      expect(waiting).toBe(5);
    } finally {
      answer();
    }
    await vi.waitFor(() => expect(waiting).toBe(20), 10_000);
  });

  it('is also done for jobs that wait in the queue where they were before', async () => {
    const calls = record('order.fetch');
    const before = worker.queues.all.find(({ name }) => name === 'orders')!;
    const [now, later] = ['SHOPEE:ORDER:1', 'SHOPEE:ORDER:2'];
    await before.add('order.fetch', { entityId: now! }, { jobId: 'old-1' });
    await before.add('order.fetch', { entityId: later! }, { jobId: 'old-2', delay: 60_000 });
    await worker.runAllJobs();
    expect(calls.sort()).toEqual([now, later]);
  });
});

describe('Sweeper', () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const addInbound = (dedupeKey: string, data: { createdAt?: Date; processedAt?: Date } = {}) =>
    db.inboundEvent.create({
      data: { source: 'SHOPEE', dedupeKey, payload: {}, createdAt: minutesAgo(3), ...data },
    });

  it('restores unfinished work after Valkey lost everything', async () => {
    const { id } = await addInbound('lost');
    await addTyped('inbound.received', id);
    await worker.relay.runOnce();
    await valkey.flushdb();
    expect(await worker.relay.runOnce()).toBe(0);

    const calls: string[] = [];
    worker.handlers.registerHandler('inbound.received', async (entityId) => {
      calls.push(entityId);
      await db.inboundEvent.update({ where: { id: entityId }, data: { processedAt: new Date() } });
    });
    expect(await worker.app.get(Sweeper).runOnce()).toEqual({ 'inbound-events': 1 });
    await worker.runAllJobs();
    expect(calls).toEqual([id]);
    expect(await worker.app.get(Sweeper).runOnce()).toEqual({ 'inbound-events': 0 });
  });

  it('queues work again although its failed job is still held', async () => {
    muteLogger('error');
    const { id } = await addInbound('failed');
    await addTyped('inbound.received', id);
    let broken = true;
    const calls: string[] = [];
    worker.handlers.registerHandler('inbound.received', async (entityId) => {
      if (broken) throw new UnrecoverableError('broken');
      calls.push(entityId);
    });
    await worker.runAllJobs();
    expect(await worker.failedJobs()).toEqual([
      { type: 'inbound.received', entityId: id, reason: 'broken' },
    ]);

    broken = false;
    await worker.app.get(Sweeper).runOnce();
    await worker.runAllJobs();
    expect(calls).toEqual([id]);
  });

  it('skips recent, processed and already queued work', async () => {
    const [, , queued, due] = [
      await addInbound('recent', { createdAt: minutesAgo(1) }),
      await addInbound('processed', { processedAt: new Date() }),
      await addInbound('queued'),
      await addInbound('due'),
    ];
    await addTyped('inbound.received', queued.id);
    // Same entity, other type: doesn't count as queued.
    await addTyped('order.fetch', due.id);

    expect(await worker.app.get(Sweeper).runOnce()).toEqual({ 'inbound-events': 1 });
    const added = await db.outboxEvent.findMany({ where: { type: 'inbound.received' } });
    expect(added.map((event) => event.entityId).sort()).toEqual([queued.id, due.id].sort());
    expect(await worker.app.get(Sweeper).runOnce()).toEqual({ 'inbound-events': 0 });
  });

  it('adds at most 1,000 events per sweep, in one statement', async () => {
    const sweeper = worker.app.get(Sweeper);
    await addInbound('one');
    const one = await countQueries(() => sweeper.runOnce());
    await db.$executeRaw`
      INSERT INTO "InboundEvent" (source, "dedupeKey", payload, "createdAt")
      SELECT 'SHOPEE', n::text, '{}', now() - interval '1 hour' FROM generate_series(1, 1200) n`;
    const many = await countQueries(() => sweeper.runOnce());
    expect(one.result).toEqual({ 'inbound-events': 1 });
    expect(many.result).toEqual({ 'inbound-events': 1000 });
    expect(many.count).toBe(one.count);
    expect(await sweeper.runOnce()).toEqual({ 'inbound-events': 200 });
  });

  it('runs the other sweeps when one fails, then reports it', async () => {
    const sweeper = worker.app.get(Sweeper);
    await addInbound('due');
    sweeper.register('broken', { type: 'refund.changed', due: Prisma.sql`SELECT (1 / 0)::text AS "entityId"` });
    sweeper.register('extra', { type: 'finance.stale', due: Prisma.sql`SELECT 'x' AS "entityId"` });
    await expect(sweeper.runOnce()).rejects.toThrow(/^Sweeps failed: broken: .*division by zero/s);
    expect((await events()).map((event) => event.type).sort()).toEqual([
      'finance.stale',
      'inbound.received',
    ]);
  });

  it('refuses a second sweep with the same name', () => {
    expect(() =>
      worker.app.get(Sweeper).register('inbound-events', {
        type: 'inbound.received',
        due: Prisma.sql`SELECT '' AS "entityId"`,
      }),
    ).toThrow('Sweep "inbound-events" is already registered');
  });

  it('does nothing while another worker holds the lock', async () => {
    await addInbound('due');
    const other = await startWorker();
    try {
      await db.runInTransaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('sweep:inbound-events'))`;
        expect(await other.app.get(Sweeper).runOnce()).toEqual({ 'inbound-events': 0 });
      });
      expect(await other.app.get(Sweeper).runOnce()).toEqual({ 'inbound-events': 1 });
    } finally {
      await other.close();
    }
  });
});

describe('Cleanup', () => {
  it('deletes finished rows older than 90 days, at most 5,000 per run in one statement', async () => {
    await db.$executeRaw`
      INSERT INTO "OutboxEvent" (type, "entityId", "publishedAt", "createdAt")
      SELECT 'order.fetch', n::text, now() - make_interval(days => days), now() - interval '100 days'
      FROM generate_series(1, 3000) n, (VALUES (91), (89)) AS age(days)`;
    await db.$executeRaw`
      INSERT INTO "OutboxEvent" (type, "entityId", "createdAt")
      VALUES ('order.fetch', 'unpublished', now() - interval '100 days')`;
    await db.$executeRaw`
      INSERT INTO "InboundEvent" (source, "dedupeKey", payload, "processedAt")
      SELECT 'SHOPEE', concat(n, '/', days), '{}', now() - make_interval(days => days)
      FROM generate_series(1, 3000) n, (VALUES (91), (89), (NULL::int)) AS age(days)`;

    const cleanup = worker.app.get(Cleanup);
    expect(await cleanup.runOnce()).toBe(5000);
    expect(await cleanup.runOnce()).toBe(1000);
    expect(await cleanup.runOnce()).toBe(0);
    expect(await db.outboxEvent.count()).toBe(3001);
    expect(await db.inboundEvent.count()).toBe(6000);
  });
});

describe('handlers', () => {
  it('refuses a second handler for a type', () => {
    record('order.fetch');
    expect(() => record('order.fetch')).toThrow('"order.fetch" already has a handler');
  });

  it('fails a job whose type has no handler, and finishes the others', async () => {
    muteLogger('warn');
    const error = muteLogger('error');
    const calls = record('purchase.requested');
    await addTyped('refund.changed', 'refund-1');
    await add('unit-1');
    await worker.runAllJobs();
    const reason = 'No handler registered for "refund.changed"';
    expect(calls).toEqual(['unit-1']);
    expect(await worker.failedJobs()).toEqual([{ type: 'refund.changed', entityId: 'refund-1', reason }]);
    expect(error).toHaveBeenCalledExactlyOnceWith(`refund.changed refund-1 failed for good: ${reason}`);
  });

  it('tries a failing job 5 times', async () => {
    muteLogger('warn');
    muteLogger('error');
    const calls: string[] = [];
    worker.handlers.registerHandler('purchase.requested', async (entityId) => {
      calls.push(entityId);
      throw new Error('provider is down');
    });
    await add('unit-1');
    await worker.runAllJobs();
    expect(calls).toHaveLength(5);
    expect(await worker.failedJobs()).toMatchObject([{ reason: 'provider is down' }]);
  });

  it('gives up at once on an UnrecoverableError', async () => {
    muteLogger('error');
    const calls: string[] = [];
    worker.handlers.registerHandler('purchase.requested', async (entityId) => {
      calls.push(entityId);
      throw new UnrecoverableError('rejected');
    });
    await add('unit-1');
    await worker.runAllJobs();
    expect(calls).toHaveLength(1);
    expect(await worker.failedJobs()).toMatchObject([{ reason: 'rejected' }]);
  });

  it('runs a job again after a RetryLater delay without using up a try', async () => {
    const RETRIES = 7;
    let calls = 0;
    worker.handlers.registerHandler('purchase.requested', async () => {
      calls += 1;
      if (calls <= RETRIES) throw new RetryLater(60_000, 'rate limited');
    });
    await add('unit-1');
    await worker.relay.runOnce();
    const purchases = worker.app
      .get(JobConsumer)
      .createWorkers({ autorun: false })
      .find(({ name }) => name === 'purchases')!;
    try {
      const job = await purchases.getNextJob('token', { block: false });
      const before = Date.now();
      await purchases.processJob(job!, 'token', () => false);
      const [delayed] = await worker.queues.all.find((q) => q.name === 'purchases')!.getDelayed();
      expect(delayed).toMatchObject({ id: job!.id, attemptsMade: 0 });
      expect(delayed!.delay).toBeGreaterThan(59_000);
      expect(delayed!.delay).toBeLessThanOrEqual(60_000 + Date.now() - before);
    } finally {
      await purchases.close();
    }

    await worker.runAllJobs();
    expect(calls).toBe(RETRIES + 1);
    expect(await worker.failedJobs()).toEqual([]);
  });
});

describe('purchase limit', () => {
  it('is shared by all workers', async () => {
    vi.stubEnv('PROVIDER_CREATE_QPS', '3');
    const others = [await startWorker(), await startWorker()];
    const workers: JobWorker[] = others.map(
      ({ app }) =>
        app.get(JobConsumer).createWorkers({ autorun: false }).find(({ name }) => name === 'purchases')!,
    );
    try {
      await add(...numbered(10));
      await worker.relay.runOnce();
      const taken = await Promise.all(
        numbered(10).map((_, index) => workers[index % 2]!.getNextJob(`token-${index}`, { block: false })),
      );
      expect(taken.filter(Boolean)).toHaveLength(3);
      expect(await waitingJobs()).toHaveLength(7);
    } finally {
      vi.unstubAllEnvs();
      await Promise.all(others.map((other) => other.close()));
    }
  });
});

describe('runAllJobs', () => {
  it('follows events that handlers add', async () => {
    worker.handlers.registerHandler('purchase.requested', (id) => addTyped('esim.issued', id));
    const calls = record('esim.issued');
    await add('unit-1', 'unit-2');
    await worker.runAllJobs();
    expect(calls.sort()).toEqual(['unit-1', 'unit-2']);
    expect(await unpublished()).toBe(0);
  });

  it('says what is left when it runs out of time', async () => {
    worker.handlers.registerHandler('purchase.requested', async () => {
      throw new RetryLater(1000, 'never ready');
    });
    await add('unit-1');
    await expect(worker.runAllJobs({ timeoutMs: 300 })).rejects.toThrow(
      /^runAllJobs did not finish in 300 ms: 1 (waiting|active|delayed) in purchases$/,
    );
  });

  it('says so when another relay holds an event', async () => {
    await add('unit-1');
    await db.$executeRaw`UPDATE "OutboxEvent" SET "claimedUntil" = now() + interval '1 minute'`;
    await expect(worker.runAllJobs()).rejects.toThrow('runAllJobs is stuck: 1 unpublished');
  });
});

describe('OutboxWorker', () => {
  it('says which types have no handler, then runs jobs by itself', async () => {
    const warn = muteLogger('warn');
    const calls = record('purchase.requested');
    await add('unit-1');
    worker.app.get(OutboxWorker).start();
    await vi.waitFor(() => expect(calls).toEqual(['unit-1']), 10_000);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'No handler for inbound.received, order.fetch, esim.issued, order.fulfilled, ' +
        'listing.prices_changed, listing.publish_requested, refund.changed, finance.stale',
    );

    // Losing all data while running doesn't stop it either.
    await valkey.flushdb();
    await add('unit-2');
    await vi.waitFor(() => expect(calls).toEqual(['unit-1', 'unit-2']), 10_000);
  });

  it('looks for purchases without an outcome', async () => {
    muteLogger('warn');
    const reconcile = vi.spyOn(worker.app.get(ReconcileService), 'runOnce');
    worker.app.get(OutboxWorker).start();
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));
  });

  it('looks whether the catalogue has to be read', async () => {
    muteLogger('warn');
    worker.app.get(OutboxWorker).start();
    await vi.waitFor(() => expect(CatalogueSync.prototype.runIfDue).toHaveBeenCalledTimes(1));
  });

  it('polls the marketplaces, and at once again while there is more to catch up on', async () => {
    muteLogger('warn');
    const poll = vi.mocked(MarketplacePoller.prototype.poll).mockResolvedValueOnce(true);
    worker.app.get(OutboxWorker).start();
    await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(POLL_SOURCES.length + 1));
  });

  it('polls each source by itself, so that a slow one holds up no other', async () => {
    muteLogger('warn');
    const [slow, busy] = POLL_SOURCES;
    let end = () => {};
    let runs = 0;
    const poll = vi.mocked(MarketplacePoller.prototype.poll).mockImplementation(async (source) => {
      if (source === slow) await new Promise<void>((resolve) => (end = resolve));
      return source === busy && ++runs < 5;
    });
    worker.app.get(OutboxWorker).start();
    await vi.waitFor(() => expect(runs).toBe(5));
    expect(poll.mock.calls.filter(([source]) => source === slow)).toHaveLength(1);
    end();
  });

  it('relays again at once after a full batch', async () => {
    muteLogger('warn');
    record('purchase.requested');
    const relay = vi.spyOn(worker.app.get(OutboxRelay), 'runOnce');
    relay.mockResolvedValueOnce(100).mockResolvedValueOnce(100).mockResolvedValue(0);
    worker.app.get(OutboxWorker).start();
    // Without that, the third run would come two seconds after the first.
    await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(3), { timeout: 800 });
  });

  it('reports unknown event types as soon as it starts', async () => {
    muteLogger('warn');
    const error = muteLogger('error');
    await db.outboxEvent.create({ data: { type: 'from.the.future', entityId: 'x' } });
    worker.app.get(OutboxWorker).start();
    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledExactlyOnceWith('Unknown event types: from.the.future'),
    );
  });

  it('counts a relay run that fails as progress, but not one that hangs', async () => {
    muteLogger('warn');
    muteLogger('error');
    const progress = vi.fn();
    let end = () => {};
    const relay = vi
      .spyOn(worker.app.get(OutboxRelay), 'runOnce')
      .mockRejectedValueOnce(new Error('Valkey is down'))
      .mockImplementation(() => new Promise<number>((resolve) => (end = () => resolve(0))));
    worker.app.get(OutboxWorker).start({ onRelayProgress: progress });

    await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(2), 3000);
    await sleep(1500);
    expect(progress).toHaveBeenCalledTimes(1);
    end();
    await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(2));
    // Let the next run end, so that closing doesn't wait for it.
    await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(3), 3000);
    end();
  });
});

describe('startTestWorker', () => {
  it.each([undefined, '7'])('leaves PROVIDER_CREATE_QPS at %s when closed', async (before) => {
    await worker.close();
    vi.stubEnv('PROVIDER_CREATE_QPS', before);
    const other = await startWorker();
    await other.close();
    expect(process.env.PROVIDER_CREATE_QPS).toBe(before);
    vi.unstubAllEnvs();
    worker = await startWorker();
  });
});

describe('when Valkey is down', () => {
  let proxy: FreezableProxy;
  let proxied: TestWorker | undefined;

  beforeEach(async () => {
    proxy = await startFreezableProxy(inject('valkeyServerUrl'));
    const url = new URL(proxy.url);
    url.pathname = new URL(testApp.valkeyUrl).pathname;
    vi.stubEnv('VALKEY_URL', url.href);
    muteLogger('warn');
    muteLogger('error');
  });

  afterEach(async () => {
    await proxied?.close();
    proxied = undefined;
    proxy?.close();
    vi.unstubAllEnvs();
  });

  it('starts anyway, leaves events alone and sends them by itself afterwards', async () => {
    proxy.cut();
    proxied = await startWorker();
    const calls: string[] = [];
    proxied.handlers.registerHandler('purchase.requested', async (id) => {
      calls.push(id);
    });
    await add('unit-1');
    await expect(proxied.relay.runOnce()).rejects.toThrow();
    expect(await events()).toMatchObject([{ publishedAt: null, claimedUntil: null }]);

    proxied.app.get(OutboxWorker).start();
    proxy.restore();
    await vi.waitFor(() => expect(calls).toEqual(['unit-1']), 20_000);
    expect(await unpublished()).toBe(0);
  });

  it('sends events later when Valkey stops between the claim and the send', async () => {
    proxied = await startWorker();
    await proxied.queues.all[0]!.waitUntilReady();
    const service = proxied.app.get(ValkeyService);
    const ping = service.ping.bind(service);
    vi.spyOn(service, 'ping').mockImplementationOnce(async () => {
      await ping();
      proxy.cut();
    });
    await add('unit-1');
    await expect(proxied.relay.runOnce()).rejects.toThrow('Valkey did not take the jobs');
    expect(await events()).toMatchObject([{ publishedAt: null, claimedUntil: expect.any(Date) }]);

    proxy.restore();
    await expireClaims();
    expect(await vi.waitFor(() => proxied!.relay.runOnce(), 10_000)).toBe(1);
    expect(await unpublished()).toBe(0);
    expect(await waitingJobs()).toHaveLength(1);
  });

  it('still lets the API accept work', async () => {
    proxy.cut();
    const databaseUrl = process.env.DATABASE_URL;
    const offline = await startTestApp({ VALKEY_URL: process.env.VALKEY_URL });
    try {
      await offline.db.runInTransaction((tx) =>
        offline.app.get(OutboxService).add(tx, [{ type: 'purchase.requested', entityId: 'unit-1' }]),
      );
      expect(await offline.db.outboxEvent.count()).toBe(1);
      expect(() => offline.app.get(OutboxRelay)).toThrow();
    } finally {
      await offline.close();
      process.env.DATABASE_URL = databaseUrl;
    }
  });

  it('still shuts down, after the running handler ends', async () => {
    proxied = await startWorker();
    let ended = false;
    const started = new Promise<void>((resolve) => {
      proxied!.handlers.registerHandler('purchase.requested', async () => {
        resolve();
        // Longer than it takes to notice that Valkey is down. The database must still be open.
        await sleep(3000);
        ended = (await proxied!.app.get(PrismaService).outboxEvent.count()) === 1;
      });
    });
    await add('unit-1');
    proxied.app.get(OutboxWorker).start();
    await started;
    // Otherwise the relay, still busy, would keep the worker open anyway.
    await vi.waitFor(async () => expect(await unpublished()).toBe(0), 10_000);
    proxy.cut();

    await proxied.close();
    expect(ended).toBe(true);
    proxied = undefined;
  }, 15_000);

  it('still shuts down when it never reached Valkey', async () => {
    proxy.cut();
    proxied = await startWorker();
    proxied.app.get(OutboxWorker).start();
    await proxied.close();
    proxied = undefined;
  }, 15_000);
});

describe('the worker process', () => {
  let child: ChildProcess | undefined;

  afterEach(() => {
    child?.kill('SIGKILL');
  });

  it('finishes the running job on SIGTERM and exits with 0', async () => {
    const { id } = await db.inboundEvent.create({
      data: { source: 'SHOPEE', dedupeKey: 'slow', payload: {} },
    });
    await addTyped('inbound.received', id);

    child = spawn(
      process.execPath,
      ['--import', './test/helpers/swc-register.ts', '--import', './test/fixtures/slow-handler.ts', 'src/worker.ts'],
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    );
    let output = '';
    child.stdout!.on('data', (chunk) => (output += chunk));
    child.stderr!.on('data', (chunk) => (output += chunk));
    const exited = once(child, 'exit');

    const first = await Promise.race([once(child, 'message'), exited]);
    expect(first, output).toEqual(['started', undefined]);
    child.kill('SIGTERM');
    expect(await exited, output).toEqual([0, null]);

    const { processedAt } = await db.inboundEvent.findUniqueOrThrow({ where: { id } });
    expect(processedAt).not.toBeNull();
    const orders = worker.queues.all.find((q) => q.name === 'orders')!;
    expect(await orders.getJobCounts('completed', 'active', 'failed')).toEqual({
      completed: 1,
      active: 0,
      failed: 0,
    });
  });
});
