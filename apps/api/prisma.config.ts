import { defineConfig } from 'prisma/config';

// Prisma 7 no longer reads .env itself. scripts/local-env.ts does, as in `pnpm db:migrate`.

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // Not Prisma's env(), which throws when unset: `prisma generate` runs without a database.
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
