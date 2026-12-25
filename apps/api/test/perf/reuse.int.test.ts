import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaService } from '../../src/db/prisma.service.js';
import { startTestApp, type TestApp } from '../helpers/containers.js';
import { createOrder, createPurchase } from '../helpers/factories.js';
import { perfCheck } from './perf-check.js';

// The server is the container of this test run, so a database "perf" there is nobody's.

const DAY_MS = 86_400_000;
let testApp: TestApp;
let source: string;
let target: string;

const onServer = async <T>(work: (client: pg.Client) => Promise<T>, url = inject('postgresUrl')) => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
};

/** What the check would change first: an order with a link to its page, and an old one. */
async function fill(db: PrismaService) {
  const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY_MS);
  await createOrder(db, { channel: 'SHOPEE', orderedAt: at(300) });
  const recent = await createOrder(db, {
    channel: 'WEBSITE',
    orderedAt: at(5),
    buyerEmail: 'buyer@example.com',
    accessTokenHash: 'a'.repeat(64),
  });
  await createPurchase(db, recent.units[0]!.id);
  await db.orderSettlement.create({
    data: { orderId: recent.id, nextReadAt: at(-1), isFinal: false },
  });
}

/** Making and dropping a database can take long while other tests write. */
const TIMEOUT_MS = 120_000;

beforeAll(async () => {
  testApp = await startTestApp();
  await fill(testApp.db);
  source = new URL(process.env.DATABASE_URL!).pathname.slice(1);
  await testApp.close();
  const url = new URL(inject('postgresUrl'));
  url.pathname = '/perf';
  target = url.href;
  process.env.PERF_DATABASE_URL = target;
});

afterAll(async () => {
  delete process.env.PERF_DATABASE_URL;
  await onServer((client) => client.query('DROP DATABASE IF EXISTS perf WITH (FORCE)'));
}, TIMEOUT_MS);

it('says so if there is none to use again', async () => {
  await expect(perfCheck(['--reuse'])).rejects.toThrow('There is no database "perf"');
});

/** Every row of every table, with the transaction that wrote it. */
const contents = () =>
  onServer(async (client) => {
    const { rows } = await client.query<{ all: string }>(
      `SELECT string_agg(format('SELECT %L AS t, xmin::text, x::text FROM %I x', relname, relname),
         ' UNION ALL ' ORDER BY relname) AS all
       FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace`,
    );
    return (await client.query(`SELECT * FROM (${rows[0]!.all}) r ORDER BY 1, 3`)).rows;
  }, target);

describe('a database "perf" that the check has not made', () => {
  beforeAll(async () => {
    await onServer((client) => client.query(`CREATE DATABASE perf TEMPLATE ${source}`));
  }, TIMEOUT_MS);

  it.each([[['--reuse']], [['--reuse', '--keep']]])(
    'is left as it is, with %j',
    { timeout: TIMEOUT_MS },
    async (args) => {
      const before = await contents();
      expect(before.length).toBeGreaterThan(5);
      const failure = await perfCheck(args).then(
        () => 'it ran',
        (error: Error) => error.message,
      );
      expect(await contents()).toEqual(before);
      expect(failure).toContain('that this check has not made');
    },
  );
});
