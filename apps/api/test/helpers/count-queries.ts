import pg from 'pg';

let sent = 0;
let counting = false;

// Every statement Prisma sends goes through this method, BEGIN and COMMIT included, so this
// counts what PostgreSQL receives rather than Prisma calls.
const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
  sent += 1;
  return query.apply(this, args);
} as typeof pg.Client.prototype.query;

/** Counts all SQL sent by this test file while `work` runs, so calls must not overlap. */
export async function countQueries<T>(
  work: () => Promise<T>,
): Promise<{ result: T; count: number }> {
  if (counting) throw new Error('countQueries calls cannot overlap');
  counting = true;
  const before = sent;
  try {
    const result = await work();
    return { result, count: sent - before };
  } finally {
    counting = false;
  }
}
