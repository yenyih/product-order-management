// Run by `pnpm db:seed`, after a build: Node can't load the TypeScript sources, which use
// decorators and name their imports `.js`. The types still come from the sources.
import { readFileSync } from 'node:fs';
import type { SampleOrder } from '../src/sample-orders.js';

const built = (path: string) => new URL(`../dist/${path}`, import.meta.url).href;
const { PrismaService } = (await import(
  built('db/prisma.service.js')
)) as typeof import('../src/db/prisma.service.js');
const { seedSampleOrders } = (await import(
  built('sample-orders.js')
)) as typeof import('../src/sample-orders.js');
const { seed } = (await import(built('seed.js'))) as typeof import('../src/seed.js');

const json = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../data/${name}.json`, import.meta.url), 'utf8'));
const db = new PrismaService({ statementTimeoutMs: 30_000 });
try {
  await seed(db, json('provider-products'));
  if (process.env.SEED_SAMPLE_ORDERS === 'true') {
    await seedSampleOrders(db, json('sample-orders') as SampleOrder[]);
  }
  console.log('Database seeded');
} finally {
  await db.onModuleDestroy();
}
