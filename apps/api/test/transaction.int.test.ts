import { NestFactory } from '@nestjs/core';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { lockListings, lockOrders, lockUnits } from '../src/db/bulk.js';
import { findDbError } from '../src/db/db-error.js';
import { PrismaService } from '../src/db/prisma.service.js';
import type { Tx } from '../src/db/transaction.js';
import { WorkerModule } from '../src/worker.module.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { createListing, createOrder } from './helpers/factories.js';

let testApp: TestApp;
let db: PrismaService;

beforeAll(async () => {
  testApp = await startTestApp();
  db = testApp.db;
});

afterAll(async () => {
  await testApp?.close();
});

/** Resolves for everyone once `size` callers have arrived; later callers pass straight through. */
function barrier(size: number): () => Promise<void> {
  let waiting = 0;
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return () => {
    if (++waiting >= size) open();
    return opened;
  };
}

const setReason = (tx: Tx, id: string, attentionReason: string) =>
  tx.order.update({ where: { id }, data: { attentionReason } });
const reasonOf = async (id: string) =>
  (await db.order.findUniqueOrThrow({ where: { id } })).attentionReason;

/** Locks an order from a second connection until the returned function is called. */
async function holdOrder(id: string): Promise<() => Promise<void>> {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let locked = () => {};
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const done = db.$transaction(
    async (tx) => {
      await lockOrders(tx, [id]);
      locked();
      await released;
    },
    { timeout: 20_000 },
  );
  await isLocked;
  return async () => {
    release();
    await done;
  };
}

describe('runInTransaction', () => {
  let a: string;
  let b: string;
  beforeEach(async () => {
    [a, b] = [(await createOrder(db)).id, (await createOrder(db)).id];
  });

  it.each([
    ['raw queries', (tx: Tx, id: string) => lockOrders(tx, [id])],
    ['model calls', (tx: Tx, id: string) => setReason(tx, id, 'x')],
  ])('retries a deadlock between %s and completes both', async (_, lock) => {
    const bothHoldOne = barrier(2);
    let attempts = 0;
    const lockThenLock = (first: string, second: string) =>
      db.runInTransaction(async (tx) => {
        attempts += 1;
        await lock(tx, first);
        await bothHoldOne();
        await lock(tx, second);
        return 'done';
      });

    await expect(Promise.all([lockThenLock(a, b), lockThenLock(b, a)])).resolves.toEqual([
      'done',
      'done',
    ]);
    expect(attempts).toBe(3);
  });

  it.each([
    [
      'a raw query',
      (tx: Tx) => tx.$executeRaw`
        UPDATE "Order" SET "attentionReason" = 'ours' WHERE id = ${a}::uuid`,
    ],
    ['a model call', (tx: Tx) => setReason(tx, a, 'ours')],
  ])('retries a serialization failure (40001) in %s', async (_, update) => {
    let attempts = 0;
    await db.runInTransaction(async (tx) => {
      // Read Committed never raises 40001, so this test asks for a stricter level.
      await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
      await tx.order.findUnique({ where: { id: a } });
      if (++attempts === 1) await setReason(db, a, 'theirs');
      await update(tx);
    });
    expect(attempts).toBe(2);
    expect(await reasonOf(a)).toBe('ours');
  });

  it.each([
    ['a raw query', (tx: Tx) => lockOrders(tx, [a])],
    ['a model call', (tx: Tx) => setReason(tx, a, 'ours')],
  ])('retries a lock timeout (55P03) in %s', async (_, lock) => {
    const release = await holdOrder(a);
    let attempts = 0;
    await db.runInTransaction(async (tx) => {
      if (++attempts === 2) await release();
      await tx.$executeRaw`SET LOCAL lock_timeout = '100ms'`;
      await lock(tx);
    });
    expect(attempts).toBe(2);
  });

  it('gives up after 3 tries with the original error and saves nothing', async () => {
    const release = await holdOrder(a);
    const errors: unknown[] = [];
    const failed = await db
      .runInTransaction(async (tx) => {
        await setReason(tx, b, 'partial');
        await tx.$executeRaw`SET LOCAL lock_timeout = '100ms'`;
        await lockOrders(tx, [a]).catch((error: unknown) => {
          errors.push(error);
          throw error;
        });
      })
      .catch((error: unknown) => error);
    await release();

    expect(errors).toHaveLength(3);
    expect(failed).toBe(errors[2]);
    expect(findDbError(failed)?.code).toBe('55P03');
    expect(await reasonOf(b)).toBeNull();
  });

  it('does not retry other errors', async () => {
    let attempts = 0;
    const { channel, externalOrderId } = await db.order.findUniqueOrThrow({ where: { id: a } });
    await expect(
      db.runInTransaction((tx) => {
        attempts += 1;
        return tx.order.update({ where: { id: b }, data: { channel, externalOrderId } });
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
    expect(attempts).toBe(1);
  });

  it('joins the transaction already running', async () => {
    const work = db.runInTransaction(async (outer) => {
      await setReason(outer, a, 'outer');
      await db.runInTransaction(async (inner) => {
        expect(inner).toBe(outer);
        await setReason(inner, b, 'inner');
      });
      throw new Error('undo');
    });
    await expect(work).rejects.toThrow('undo');
    expect(await reasonOf(a)).toBeNull();
    expect(await reasonOf(b)).toBeNull();
  });

  it('uses Read Committed', async () => {
    const level = await db.runInTransaction((tx) => tx.$queryRaw`SHOW transaction_isolation`);
    expect(level).toEqual([{ transaction_isolation: 'read committed' }]);
  });
});

describe('row locks', () => {
  const orders = async () => {
    const created = await Promise.all([createOrder(db), createOrder(db), createOrder(db)]);
    return created.map((order) => order.id);
  };
  const listings = async () => [(await createListing(db)).id, (await createListing(db)).id];
  const units = async () => (await createOrder(db, { quantity: 3 })).units.map((unit) => unit.id);

  it.each([
    ['lockOrders', lockOrders, orders, 'Order'],
    ['lockListings', lockListings, listings, 'Listing'],
    ['lockUnits', lockUnits, units, 'EsimUnit'],
  ])('%s locks existing rows in id order with one statement', async (_, lock, create, table) => {
    const ids = await create();
    const sorted = [...ids].sort();
    const unsorted = [...sorted].reverse();
    const missing = '00000000-0000-7000-8000-000000000000';

    await db.runInTransaction(async (tx) => {
      const { result, count } = await countQueries(() => lock(tx, [...unsorted, missing]));
      expect(result).toEqual(sorted);
      expect(count).toBe(1);

      const free = await db.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM "${table}" WHERE id = ANY($1::uuid[]) FOR UPDATE SKIP LOCKED`,
        ids,
      );
      expect(free).toEqual([]);
    });
  });

  it('accepts no ids', async () => {
    expect(await db.runInTransaction((tx) => lockOrders(tx, []))).toEqual([]);
  });

  it('never deadlocks when two callers pass opposite orders', async () => {
    const ids = await orders();
    let attempts = 0;
    const lockAll = (order: string[]) =>
      db.runInTransaction(async (tx) => {
        attempts += 1;
        await lockOrders(tx, order);
        await sleep(20);
      });
    await Promise.all([lockAll(ids), lockAll([...ids].reverse()), lockAll(ids)]);
    expect(attempts).toBe(3);
  });
});

describe('countQueries', () => {
  it('counts the statements PostgreSQL receives', async () => {
    const { result, count } = await countQueries(() => db.runInTransaction((tx) => tx.order.count()));
    expect(result).toBeGreaterThan(0);
    expect(count).toBe(4); // BEGIN, SET TRANSACTION, SELECT, COMMIT
  });

  it('starts from zero each time', async () => {
    expect((await countQueries(() => db.$queryRaw`SELECT 1`)).count).toBe(1);
    expect((await countQueries(async () => 'nothing')).count).toBe(0);
  });

  it('refuses overlapping calls, which would count each other', async () => {
    await countQueries(async () => {
      await expect(countQueries(async () => {})).rejects.toThrow('cannot overlap');
    });
  });
});

describe('session settings', () => {
  const showSettings = async (client: PrismaService) => {
    const show = () => client.$queryRaw<Record<string, string>[]>`
      SELECT current_setting('lock_timeout') AS lock_timeout,
        current_setting('idle_in_transaction_session_timeout') AS idle_in_transaction_session_timeout,
        current_setting('statement_timeout') AS statement_timeout,
        current_setting('TimeZone') AS timezone,
        pg_backend_pid()::text AS pid, pg_sleep(0.1)::text`;
    const rows = (await Promise.all([show(), show(), show()])).flat();
    expect(new Set(rows.map((row) => row.pid)).size).toBe(3);
    return rows;
  };
  const limits = {
    lock_timeout: '3s',
    idle_in_transaction_session_timeout: '10s',
    timezone: 'UTC',
  };

  it('limits every API connection', async () => {
    for (const row of await showSettings(db)) {
      expect(row).toMatchObject({ ...limits, statement_timeout: '5s' });
    }
  });

  it('gives the worker longer statements', async () => {
    const worker = await NestFactory.createApplicationContext(WorkerModule, { logger: false });
    try {
      for (const row of await showSettings(worker.get(PrismaService))) {
        expect(row).toMatchObject({ ...limits, statement_timeout: '30s' });
      }
    } finally {
      await worker.close();
    }
  });
});
