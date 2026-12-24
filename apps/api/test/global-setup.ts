import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { GenericContainer } from 'testcontainers';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string;
    templateDatabase: string;
    valkeyServerUrl: string;
  }
}

const TEMPLATE_DATABASE = 'template_migrated';

/**
 * Starts one PostgreSQL and one Valkey container for the whole run, and migrates one database
 * that each test file then copies.
 */
export default async function setup(project: TestProject) {
  const [postgres, valkey] = await Promise.all([
    new PostgreSqlContainer('postgres:17-alpine').start(),
    new GenericContainer('valkey/valkey:8-alpine')
      // One logical database per test file; the default of 16 is too few.
      .withCommand([
        'valkey-server',
        '--appendonly', 'yes',
        '--maxmemory-policy', 'noeviction',
        '--databases', '1024',
      ])
      .withExposedPorts(6379)
      .start(),
  ]);

  // `migrate deploy` creates the database.
  const templateUrl = new URL(postgres.getConnectionUri());
  templateUrl.pathname = `/${TEMPLATE_DATABASE}`;
  await promisify(execFile)('node_modules/.bin/prisma', ['migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: templateUrl.href },
  });

  project.provide('postgresUrl', postgres.getConnectionUri());
  project.provide('templateDatabase', TEMPLATE_DATABASE);
  project.provide('valkeyServerUrl', `redis://${valkey.getHost()}:${valkey.getMappedPort(6379)}`);

  return async () => {
    await Promise.all([postgres.stop(), valkey.stop()]);
  };
}
