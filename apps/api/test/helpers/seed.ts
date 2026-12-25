import { PrismaService } from '../../src/db/prisma.service.js';
import { seed } from '../../src/seed.js';

/**
 * Seeds the test's database as `pnpm db:seed` does, with the limits of that script. Those of the API
 * end a transaction after 10 seconds, which is too short when other tests use the machine as well.
 */
export async function seedDatabase(catalogue: unknown): Promise<void> {
  const db = new PrismaService({ statementTimeoutMs: 30_000 });
  try {
    await seed(db, catalogue);
  } finally {
    await db.onModuleDestroy();
  }
}
