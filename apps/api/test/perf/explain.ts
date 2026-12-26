import pg from 'pg';

// Measures the SQL that the services really send. Every statement of Prisma goes through this
// method, so nothing here is written again by hand. While something is measured, each statement is
// first explained, with its own parameters and in its own transaction, and then run and timed.
// Nothing stays: what would be saved is rolled back.

export interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Temp Written Blocks'?: number;
  Plans?: PlanNode[];
}

export interface Statement {
  text: string;
  /** Planning, running and its triggers, as PostgreSQL measured them. */
  explainMs: number;
  /** From sending the statement itself to having its rows, without EXPLAIN. */
  runMs: number;
  /** Returned or changed. */
  rows: number;
  plan: PlanNode;
}

type Send = (...args: unknown[]) => unknown;
const send = pg.Client.prototype.query as Send;
const inTransaction = new WeakSet<pg.Client>();
let statements: Statement[] | undefined;

const MEASURED = /^\s*(SELECT|WITH|INSERT|UPDATE|DELETE)\b/i;

async function observe(client: pg.Client, config: unknown, values: unknown): Promise<unknown> {
  const { text } = typeof config === 'string' ? { text: config } : (config as { text: string });
  const plain = (sql: string) => send.call(client, sql) as Promise<unknown>;
  if (/^\s*(BEGIN|START)\b/i.test(text)) inTransaction.add(client);
  if (/^\s*(COMMIT|ROLLBACK)\s*$/i.test(text)) {
    inTransaction.delete(client);
    return plain('ROLLBACK');
  }
  const run = () => send.call(client, config, values) as Promise<unknown>;
  if (!MEASURED.test(text)) return run();

  const measured = typeof config === 'string' ? { values } : (config as { values?: unknown[] });
  const isOpen = inTransaction.has(client);
  await plain(isOpen ? 'SAVEPOINT explained' : 'BEGIN');
  const explained = (await send.call(client, {
    text: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`,
    values: measured.values ?? values,
  })) as pg.QueryResult<{ 'QUERY PLAN': Explained[] }>;
  await plain(isOpen ? 'ROLLBACK TO SAVEPOINT explained' : 'ROLLBACK');
  if (!isOpen) await plain('BEGIN');
  const started = performance.now();
  let runMs: number;
  let result: pg.QueryResult;
  try {
    result = (await run()) as pg.QueryResult;
    runMs = performance.now() - started;
  } finally {
    if (!isOpen) await plain('ROLLBACK');
  }
  const found = explained.rows[0]!['QUERY PLAN'][0]!;
  statements?.push({
    text,
    explainMs: found['Planning Time'] + found['Execution Time'],
    runMs,
    rows: result.rowCount ?? 0,
    plan: found.Plan,
  });
  return result;
}

interface Explained {
  Plan: PlanNode;
  'Planning Time': number;
  /** Includes the triggers, such as foreign keys. */
  'Execution Time': number;
}

pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
  if (!statements) return send.apply(this, args);
  const callback = args.at(-1);
  const [config, values] = args;
  if (typeof callback !== 'function') return observe(this, config, values);
  // This is how a pool asks, outside any transaction.
  observe(this, config, typeof values === 'function' ? undefined : values).then(
    (result) => callback(null, result),
    (error: unknown) => callback(error),
  );
  return undefined;
} as typeof pg.Client.prototype.query;

/** The statements that `work` sends, in order. Whatever it throws is thrown once it has ended. */
export async function statementsOf(work: () => Promise<unknown>): Promise<Statement[]> {
  if (statements) throw new Error('One at a time');
  const found: Statement[] = (statements = []);
  try {
    await work();
  } finally {
    statements = undefined;
  }
  return found;
}

export const nodesOf = (plan: PlanNode): PlanNode[] => [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];

/** The rows of a table that a node has read, also those that it threw away. */
export function rowsRead(node: PlanNode): number {
  const each =
    (node['Actual Rows'] ?? 0) +
    (node['Rows Removed by Filter'] ?? 0) +
    (node['Rows Removed by Index Recheck'] ?? 0);
  return each * (node['Actual Loops'] ?? 1);
}
