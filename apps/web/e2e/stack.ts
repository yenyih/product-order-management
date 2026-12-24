import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { GenericContainer } from 'testcontainers';
import { freeHostPort } from '../../api/test/helpers/host-port.ts';

// Everything the browser tests need, built before and started here: PostgreSQL and Valkey in
// containers of their own, the mocks, the API, the worker and the web app, on free ports.

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const API = join(WEB, '../api');
const MOCKS = join(WEB, '../mocks');
export const LOGS = join(WEB, 'test-results/logs');

const READY_WITHIN_MS = 60_000;
const STOP_WITHIN_MS = 15_000;

export const WEBSITE_API_KEY = 'e2e-website-key';

/** Local test values only. */
export const SECRETS = {
  PROVIDER_ACCOUNT_ID: 'CHANNEL_001',
  PROVIDER_SECRET: 'e2e-provider-secret',
  PROVIDER_WEBHOOK_SECRET: 'e2e-provider-secret',
  WEBSITE_API_KEY,
  TOKEN_ENCRYPTION_KEY: 'dGVzdC1vbmx5LXRva2VuLWVuY3J5cHRpb24ta2V5ISE=',
  ORDER_PAGE_SECRET: 'e2e-only-order-page-secret-32-chars',
  SHOPEE_PARTNER_ID: '2000001',
  SHOPEE_PARTNER_KEY: 'e2e-shopee-partner-key',
  SHOPEE_SHOP_ID: '100001',
  SHOPEE_REFRESH_TOKEN: 'e2e-shopee-refresh-token',
  LAZADA_APP_KEY: '300001',
  LAZADA_APP_SECRET: 'e2e-lazada-app-secret',
  LAZADA_REFRESH_TOKEN: 'e2e-lazada-refresh-token',
};

export interface Stack {
  webUrl: string;
  apiUrl: string;
  mocksUrl: string;
  /** The container of the database, for the tests to make time pass in. */
  databaseId: string;
  stop: () => Promise<void>;
}

export async function startStack(): Promise<Stack> {
  mkdirSync(LOGS, { recursive: true });
  const stops: (() => Promise<unknown>)[] = [];
  // The last one started stops first, so that nothing loses its database while it still works.
  const stop = () =>
    stops
      .splice(0)
      .reduceRight<Promise<unknown>>(
        (before, next) => before.then(next).catch((error: unknown) => console.error(error)),
        Promise.resolve(),
      )
      .then(() => undefined);

  try {
    // Testcontainers removes both containers too if this process dies.
    process.env.TESTCONTAINERS_RYUK_PORT = String(await freeHostPort());
    const postgres = await new PostgreSqlContainer('postgres:17-alpine')
      .withExposedPorts({ container: 5432, host: await freeHostPort() })
      .start();
    stops.push(() => postgres.stop());
    const valkey = await new GenericContainer('valkey/valkey:8-alpine')
      .withCommand(['valkey-server', '--appendonly', 'yes', '--maxmemory-policy', 'noeviction'])
      .withExposedPorts({ container: 6379, host: await freeHostPort() })
      .start();
    stops.push(() => valkey.stop());

    const ports = {
      mocks: await freeHostPort(),
      api: await freeHostPort(),
      web: await freeHostPort(),
    };
    const mocksUrl = `http://127.0.0.1:${ports.mocks}`;
    const apiUrl = `http://127.0.0.1:${ports.api}`;
    const webUrl = `http://localhost:${ports.web}`;
    const DATABASE_URL = postgres.getConnectionUri();
    const backEnd = {
      ...SECRETS,
      DATABASE_URL,
      VALKEY_URL: `redis://${valkey.getHost()}:${valkey.getMappedPort(6379)}`,
      WEB_ORIGIN: webUrl,
      // The web app is the one proxy in front of the API.
      TRUST_PROXY: '1',
      ORDER_PAGE_URL: `${webUrl}/order`,
      MARKETPLACE_GO_LIVE_AT: '2020-01-01T00:00:00Z',
      PROVIDER_BASE_URL: `${mocksUrl}/openapi`,
      SHOPEE_BASE_URL: `${mocksUrl}/shopee`,
      LAZADA_BASE_URL: `${mocksUrl}/lazada/rest`,
      LAZADA_AUTH_URL: `${mocksUrl}/lazada/rest`,
      MAIL_URL: `${mocksUrl}/mail`,
      SHOPEE_PUSH_URL: `${apiUrl}/webhooks/shopee`,
      LAZADA_PUSH_URL: `${apiUrl}/webhooks/lazada`,
      PROVIDER_WEBHOOK_URL: `${apiUrl}/webhooks/provider`,
    };

    const run = promisify(execFile);
    const env = {
      ...process.env,
      DATABASE_URL,
      SEED_LOCAL_USERS: 'true',
      NODE_ENV: 'test' as const,
    };
    await run('node_modules/.bin/prisma', ['migrate', 'deploy'], { cwd: API, env });
    await run(process.execPath, ['prisma/seed.ts'], { cwd: API, env });

    const start = async (
      name: string,
      script: string,
      cwd: string,
      own: object,
      ready?: string,
    ) => {
      const child = spawn(process.execPath, [script], {
        cwd,
        env: { PATH: process.env.PATH, NODE_ENV: 'production', ...own },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      stops.push(() => end(child));
      const log = createWriteStream(join(LOGS, `${name}.log`));
      child.stdout.pipe(log);
      child.stderr.pipe(log);
      if (ready) await answers(name, child, ready);
    };
    await start(
      'mocks',
      'dist/main.js',
      MOCKS,
      { ...backEnd, MOCKS_PORT: ports.mocks, MOCK_WEBHOOK_DELAY_MS: 50 },
      `${mocksUrl}/health`,
    );
    await start('api', 'dist/main.js', API, { ...backEnd, PORT: ports.api }, `${apiUrl}/health`);
    await start('worker', 'dist/worker.js', API, backEnd);
    await start(
      'web',
      'server.ts',
      WEB,
      { WEB_PORT: ports.web, API_URL: apiUrl },
      `${webUrl}/login`,
    );
    return { webUrl, apiUrl, mocksUrl, databaseId: postgres.getId(), stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Waits until `url` gives any answer. */
async function answers(name: string, child: ChildProcess, url: string): Promise<void> {
  const deadline = Date.now() + READY_WITHIN_MS;
  const attempt = async (): Promise<void> => {
    if (child.exitCode !== null) throw new Error(`${name} ended early, see ${LOGS}/${name}.log`);
    if (
      await fetch(url).then(
        () => true,
        () => false,
      )
    )
      return;
    if (Date.now() > deadline) throw new Error(`${name} did not start, see ${LOGS}/${name}.log`);
    await delay(200);
    return attempt();
  };
  await attempt();
}

async function end(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), STOP_WITHIN_MS);
  await exited;
  clearTimeout(force);
}
