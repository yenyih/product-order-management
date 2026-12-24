// Run by `pnpm db:seed`, after a build: Node can't load the TypeScript sources, which use
// decorators and name their imports `.js`. The types still come from the sources.
import { readFileSync } from 'node:fs';

const built = (path: string) => new URL(`../dist/${path}`, import.meta.url).href;
const { PrismaService } = (await import(
  built('db/prisma.service.js')
)) as typeof import('../src/db/prisma.service.js');
const { seed } = (await import(built('seed.js'))) as typeof import('../src/seed.js');

const catalogue = new URL('../../../data/provider-products.json', import.meta.url);
const db = new PrismaService({ statementTimeoutMs: 30_000 });
try {
  await seed(db, JSON.parse(readFileSync(catalogue, 'utf8')));
  console.log('Database seeded');
} finally {
  await db.onModuleDestroy();
}
