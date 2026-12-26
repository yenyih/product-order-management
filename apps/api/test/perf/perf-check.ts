/* eslint-disable no-await-in-loop -- What is measured has to run by itself, one after the other. */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { measuredCases, type Case } from './cases.js';
import { nodesOf, rowsRead, type Statement, statementsOf } from './explain.js';
import { measureReportsAtOnce } from './reports-at-once.js';
import { type Services, startServices } from './services.js';

const DATABASE = 'perf';
/** On the database, so that one that someone else has made is never dropped. */
const MARK = 'Made by pnpm perf:check';
const ROUNDS = 5;
/** A table with more rows than this is large. */
const LARGE = 10_000;
/** Settlements that are due at once in the lopsided case. */
const DUE_AT_ONCE = 185_000;

const API = fileURLToPath(new URL('../..', import.meta.url));
const SEED = new URL('../../../../scripts/perf-seed.sql', import.meta.url);

/** Throws unless the database is called "perf". */
export function targetOf(env: NodeJS.ProcessEnv): URL {
  const given = env.PERF_DATABASE_URL;
  const url = new URL(given ?? env.DATABASE_URL ?? 'missing:DATABASE_URL');
  if (!given) url.pathname = `/${DATABASE}`;
  if (url.pathname !== `/${DATABASE}`) {
    throw new Error(`PERF_DATABASE_URL has to name the database "${DATABASE}", and nothing else`);
  }
  return url;
}

async function withClient<T>(url: URL, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

const onServer = <T>(target: URL, work: (client: pg.Client) => Promise<T>) => {
  const url = new URL(target);
  url.pathname = '/postgres';
  return withClient(url, work);
};

/** Whether there is one. Throws if this check has not made it. */
async function isThere(client: pg.Client): Promise<boolean> {
  const { rows } = await client.query<{ mark: string | null }>(
    `SELECT shobj_description(oid, 'pg_database') AS mark FROM pg_database WHERE datname = $1`,
    [DATABASE],
  );
  if (rows.length > 0 && rows[0]!.mark !== MARK) {
    throw new Error(`There is a database "${DATABASE}" that this check has not made. Remove it yourself`);
  }
  return rows.length > 0;
}

const drop = (target: URL) =>
  onServer(target, async (client) => {
    if (await isThere(client)) await client.query(`DROP DATABASE ${DATABASE} WITH (FORCE)`);
  });

async function load(target: URL): Promise<void> {
  await drop(target);
  await onServer(target, async (client) => {
    await client.query(`CREATE DATABASE ${DATABASE}`);
    await client.query(`COMMENT ON DATABASE ${DATABASE} IS '${MARK}'`);
  });
  await promisify(execFile)('node_modules/.bin/prisma', ['migrate', 'deploy'], {
    cwd: API,
    env: { ...process.env, DATABASE_URL: target.href },
  });
  const { PrismaService } = await import('../../src/db/prisma.service.js');
  const { seed } = await import('../../src/seed.js');
  const db = new PrismaService({ statementTimeoutMs: 30_000 });
  try {
    const catalogue = new URL('../../../../data/provider-products.json', import.meta.url);
    await seed(db, JSON.parse(readFileSync(catalogue, 'utf8')));
  } finally {
    await db.onModuleDestroy();
  }
  await withClient(target, async (client) => {
    await client.query(readFileSync(SEED, 'utf8'));
    await client.query('VACUUM ANALYZE');
  });
}

async function describe(target: URL): Promise<Map<string, number>> {
  return withClient(target, async (client) => {
    const { rows: tables } = await client.query<{ name: string; rows: number }>(
      `SELECT relname AS name, reltuples::int AS rows FROM pg_class
       WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND reltuples > 0
       ORDER BY reltuples DESC`,
    );
    const { rows } = await client.query<Record<string, string>>(
      `SELECT version(), pg_size_pretty(pg_database_size(current_database())) AS size,
         current_setting('shared_buffers') AS buffers, current_setting('work_mem') AS "workMem"`,
    );
    const { version, size, buffers, workMem } = rows[0]!;
    const gb = (bytes: number) => (bytes / 2 ** 30).toFixed(1);
    console.log(`\n${version}\nshared_buffers ${buffers}, work_mem ${workMem}, database ${size}`);
    console.log(
      `${cpus().length} CPUs (${cpus()[0]?.model}), ${gb(totalmem())} GB RAM, ${gb(freemem())} GB unused, ` +
        `load ${loadavg()[0]!.toFixed(1)}, Node ${process.version}, ${new Date().toISOString()}`,
    );
    console.log(tables.slice(0, 16).map(({ name, rows: n }) => `${name} ${n.toLocaleString('en')}`).join(', '));
    return new Map(tables.map(({ name, rows: n }) => [name, n]));
  });
}

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;
const ms = (value: number) => value.toFixed(value < 10 ? 1 : 0);

interface Measured {
  explainMs: number;
  runMs: number;
  slowestMs: number;
  last: Statement;
}

/** Runs it several times, and takes the median of each of its statements. */
async function measure({ run }: Case): Promise<Measured[]> {
  const rounds: Statement[][] = [];
  // One after the other, as they would disturb each other.
  while (rounds.length < ROUNDS) rounds.push(await statementsOf(run));
  const counts = new Set(rounds.map(({ length }) => length));
  if (counts.size > 1) throw new Error(`Sent ${[...counts].join(' or ')} statements`);
  return rounds[0]!.map((_, index) => {
    const each = rounds.map((round) => round[index]!);
    return {
      explainMs: median(each.map(({ explainMs }) => explainMs)),
      runMs: median(each.map(({ runMs }) => runMs)),
      slowestMs: Math.max(...each.map(({ explainMs, runMs }) => Math.max(explainMs, runMs))),
      last: each.at(-1)!,
    };
  });
}

/** Large tables that were read from one end to the other. */
const wholeTables = (statement: Statement, sizes: Map<string, number>): string[] =>
  nodesOf(statement.plan).flatMap((node) => {
    const table = node['Relation Name'];
    const size = sizes.get(table ?? '') ?? 0;
    if (!table || size <= LARGE) return [];
    // Through an index too, if that leads to nearly every row.
    return node['Node Type'].includes('Seq Scan') || rowsRead(node) > size * 0.9 ? [table] : [];
  });

const shortened = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 90);

/** What is wrong, in words. */
export async function check(cases: Case[], sizes: Map<string, number>): Promise<string[]> {
  const failures: string[] = [];
  for (const one of cases) {
    let measured: Measured[];
    try {
      measured = await measure(one);
    } catch (error) {
      failures.push(`${one.name}: ${error instanceof Error ? error.message : String(error)}`);
      console.log(`${one.name}: could not be measured`);
      continue;
    }
    if (measured.length === 0) {
      failures.push(`${one.name}: sent no statement`);
      console.log(`${one.name}: sent no statement`);
      continue;
    }
    const main = measured.reduce((a, b) =>
      Math.max(a.explainMs, a.runMs) >= Math.max(b.explainMs, b.runMs) ? a : b,
    );
    // Something that wasn't sent, or found nothing, is quick for the wrong reason.
    if (!measured.some(({ last }) => one.sends.test(last.text) && last.rows >= (one.atLeast ?? 1))) {
      failures.push(`${one.name}: did not send what it is about, or that found nothing`);
    }
    const whole = [...new Set(measured.flatMap(({ last }) => wholeTables(last, sizes)))];
    const pages = (each: Measured) =>
      (each.last.plan['Shared Hit Blocks'] ?? 0) + (each.last.plan['Shared Read Blocks'] ?? 0);
    const temp = (main.last.plan['Temp Written Blocks'] ?? 0) / 128;
    console.log(
      `| ${one.name} | ${measured.length} | ${ms(main.explainMs)} | ${ms(main.runMs)} | ${ms(main.slowestMs)} ` +
        `| ${pages(main).toLocaleString('en')} | ${main.last.rows} | ${temp ? `${temp.toFixed(0)} MB temp ` : ''}${whole.length ? `whole ${whole.join(', ')}` : ''} |`,
    );
    const tooSlow = measured.filter((each) => Math.max(each.explainMs, each.runMs) > one.limitMs);
    failures.push(
      ...tooSlow.map(
        (each) =>
          `${one.name}: ${ms(Math.max(each.explainMs, each.runMs))} ms, more than ${one.limitMs}: ${shortened(each.last.text)}`,
      ),
      ...(one.mayReadAll ? [] : whole.map((table) => `${one.name}: reads all of ${table}`)),
    );
  }
  return failures;
}

const header = () =>
  console.log(
    `\n| Query (its slowest statement, medians of ${ROUNDS}) | Statements | EXPLAIN ms | Run ms | Worst ms | Pages | Rows | Notes |\n|---|---|---|---|---|---|---|---|`,
  );

/** Resolves to whether every query kept to its limit. */
export async function perfCheck(args: string[]): Promise<boolean> {
  const unknown = args.filter((arg) => arg !== '--keep' && arg !== '--reuse');
  if (unknown.length > 0) throw new Error(`Unknown option ${unknown.join(' ')}`);
  const target = targetOf(process.env);
  // Before anything else: what follows writes to it.
  if (args.includes('--reuse') && !(await onServer(target, isThere))) {
    throw new Error(`There is no database "${DATABASE}" to use again. Run it with --keep first`);
  }
  // Its users can log in nowhere: the database goes away, or stays on this machine.
  Object.assign(process.env, { DATABASE_URL: target.href, SEED_LOCAL_USERS: 'true' });
  let services: Services | undefined;
  try {
    if (!args.includes('--reuse')) {
      console.log('Making 500,000 order items. This takes a few minutes and a few GB of disk.');
      const started = performance.now();
      await load(target);
      console.log(`Loaded in ${((performance.now() - started) / 1000).toFixed(0)} s`);
    }
    services = await startServices();
    const sizes = await describe(target);
    const { usual, lopsided } = await measuredCases(services);
    header();
    const failures = await check(usual, sizes);
    failures.push(...(await measureReportsAtOnce(services)));

    // Settlements that all came due together, as after a long outage.
    await withClient(target, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE "OrderSettlement" SET "nextReadAt" = now() - interval '1 hour' WHERE id IN (
           SELECT id FROM "OrderSettlement" ORDER BY "orderId" LIMIT ${DUE_AT_ONCE})`,
      );
      await client.query('VACUUM ANALYZE "OrderSettlement"');
      console.log(`\n${rowCount?.toLocaleString('en')} settlements due at once:`);
    });
    header();
    failures.push(...(await check(lopsided, sizes)));
    // As it was, for the next run with --reuse.
    if (args.includes('--keep')) {
      await withClient(target, (client) =>
        client.query(`UPDATE "OrderSettlement" SET "nextReadAt" =
          CASE WHEN NOT "isFinal" THEN now() + interval '1 day' * (random() - 0.01) END`),
      );
    }

    console.log(failures.length > 0 ? `\nFAILED\n${failures.join('\n')}` : '\nEvery query is within its limit.');
    return failures.length === 0;
  } finally {
    await services?.close();
    if (args.includes('--keep')) console.log('The database "perf" is still there, with a few GB.');
    else await drop(target);
  }
}
