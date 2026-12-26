import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import pg from 'pg';
import { inject } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { PrismaService } from '../../src/db/prisma.service.js';
import { limitBodies } from '../../src/http/body-limit.js';

export interface TestApp {
  app: INestApplication;
  db: PrismaService;
  valkeyUrl: string;
  close: () => Promise<void>;
}

/** Copies the migrated template, which is much faster than migrating each file's database. */
async function createDatabase(): Promise<string> {
  const url = new URL(inject('postgresUrl'));
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name} TEMPLATE ${inject('templateDatabase')}`);
  } finally {
    await admin.end();
  }
  url.pathname = `/${name}`;
  return url.href;
}

/** Claims an unused Valkey logical database; database 0 only holds the counter. */
async function claimValkeyDatabase(): Promise<string> {
  const url = new URL(inject('valkeyServerUrl'));
  const client = new Redis(url.href);
  try {
    url.pathname = `/${await client.incr('test:next-database')}`;
  } finally {
    client.disconnect();
  }
  return url.href;
}

/**
 * Boots the API against a database and a Valkey database owned by the calling test file.
 * `env` overrides variables before boot, e.g. to point a dependency at a closed port.
 */
export async function startTestApp(env: NodeJS.ProcessEnv = {}): Promise<TestApp> {
  const [databaseUrl, valkeyUrl] = await Promise.all([createDatabase(), claimValkeyDatabase()]);
  Object.assign(process.env, { DATABASE_URL: databaseUrl, VALKEY_URL: valkeyUrl }, env);

  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = module.createNestApplication<NestExpressApplication>();
  limitBodies(app);
  await app.init();

  return { app, db: app.get(PrismaService), valkeyUrl, close: () => app.close() };
}
