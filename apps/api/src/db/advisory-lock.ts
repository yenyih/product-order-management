import type { PrismaService } from './prisma.service.js';
import type { Tx } from './transaction.js';

/**
 * Runs `work` in a transaction unless another process is running it under the same name.
 * Returns null in that case. PostgreSQL frees the lock when the transaction or connection ends.
 */
export function runExclusively<T>(
  db: PrismaService,
  name: string,
  work: (tx: Tx) => Promise<T>,
): Promise<T | null> {
  return db.runInTransaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ locked: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtext(${name})) AS locked`;
    return row!.locked ? work(tx) : null;
  });
}
