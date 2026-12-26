import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { GenericContainer } from 'testcontainers';
import type { TestProject } from 'vitest/node';
import { freeHostPort } from './helpers/host-port.js';

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string;
    templateDatabase: string;
    valkeyServerUrl: string;
  }
}

const TEMPLATE_DATABASE = 'template_migrated';
/** Both take a few seconds, once their images are there. */
const STARTUP_TIMEOUT_MS = 30_000;

/** Starts a container on a host port of our own choice. A second try gets another port. */
async function start<T>(name: string, run: (hostPort: number) => Promise<T>): Promise<T> {
  const attempt = async () => {
    // Testcontainers starts a container of its own first, which removes ours if this process dies.
    process.env.TESTCONTAINERS_RYUK_PORT = String(await freeHostPort());
    return run(await freeHostPort());
  };
  try {
    return await attempt();
  } catch (error) {
    console.warn(`${name} did not start, trying once more: ${messageOf(error)}`);
  }
  return attempt().catch((error: unknown) => {
    throw new Error(`${name} did not start, so no test can run: ${messageOf(error)}`);
  });
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Starts one PostgreSQL and one Valkey container for the whole run, and migrates one database
 * that each test file then copies. If any of it fails, it leaves no container behind.
 */
export default async function setup(project: TestProject) {
  const starting = [
    start('PostgreSQL', (host) =>
      new PostgreSqlContainer('postgres:17-alpine')
        .withExposedPorts({ container: 5432, host })
        .withStartupTimeout(STARTUP_TIMEOUT_MS)
        .start(),
    ),
    start('Valkey', (host) =>
      new GenericContainer('valkey/valkey:8-alpine')
        // One logical database per test file; the default of 16 is too few.
        .withCommand([
          'valkey-server',
          '--appendonly', 'yes',
          '--maxmemory-policy', 'noeviction',
          '--databases', '1024',
        ])
        .withExposedPorts({ container: 6379, host })
        .withStartupTimeout(STARTUP_TIMEOUT_MS)
        .start(),
    ),
  ] as const;
  const stopAll = async () => {
    const started = await Promise.allSettled(starting);
    await Promise.all(
      started.map((result) => (result.status === 'fulfilled' ? result.value.stop() : undefined)),
    );
  };

  try {
    const [postgres, valkey] = await Promise.all(starting);
    // `migrate deploy` creates the database.
    const templateUrl = new URL(postgres.getConnectionUri());
    templateUrl.pathname = `/${TEMPLATE_DATABASE}`;
    await promisify(execFile)('node_modules/.bin/prisma', ['migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: templateUrl.href },
    });

    project.provide('postgresUrl', postgres.getConnectionUri());
    project.provide('templateDatabase', TEMPLATE_DATABASE);
    project.provide('valkeyServerUrl', `redis://${valkey.getHost()}:${valkey.getMappedPort(6379)}`);
  } catch (error) {
    await stopAll();
    throw error;
  }
  return stopAll;
}
