import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import request from 'supertest';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { redaction } from '../src/logging/redaction.js';
import { OutboxService } from '../src/outbox/outbox.service.js';
import type { OutboxType } from '../src/outbox/events.js';
import { startTestApp, type TestApp } from './helpers/containers.js';

type Line = Record<string, unknown> & { level: number; msg?: string; context?: string };

/** The real API or worker, run from the sources, and everything it prints. */
async function start(entry: 'main' | 'worker', env: NodeJS.ProcessEnv = {}, preload?: string) {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [
      '--import',
      './test/helpers/swc-register.ts',
      ...(preload ? ['--import', preload] : []),
      `src/${entry}.ts`,
    ],
    {
      env: { ...process.env, LOG_LEVEL: 'info', PORT: String(port), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk) => (stdout += chunk));
  child.stderr!.on('data', (chunk) => (stderr += chunk));
  // Fails on anything that isn't one JSON object per line.
  const lines = () =>
    stdout
      .slice(0, stdout.lastIndexOf('\n') + 1)
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Line);
  const exited = once(child, 'close') as Promise<[number | null, string | null]>;
  const waitFor = (msg: string) =>
    vi.waitFor(() => {
      const line = lines().find((candidate) => candidate.msg === msg);
      expect(line, stdout + stderr).toBeDefined();
      return line!;
    }, 15_000);
  return {
    child,
    url: `http://127.0.0.1:${port}`,
    lines,
    waitFor,
    exited,
    output: () => stdout + stderr,
    stderr: () => stderr,
  };
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0);
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  server.close();
  return port;
}

const children: ChildProcess[] = [];
let testApp: TestApp;

beforeAll(async () => {
  testApp = await startTestApp();
});

afterAll(async () => {
  await testApp?.close();
});

afterEach(() => {
  children.splice(0).forEach((child) => child.kill('SIGKILL'));
});

const STARTED = 'Nest application successfully started';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('the API log', () => {
  it('has one line per request, with an ID that the response repeats', async () => {
    const api = await start('main');
    await api.waitFor(STARTED);

    const res = await request(api.url).get('/nope?q=hide-me').set('x-request-id', 'Ab-1_2');
    expect(res.headers['x-request-id']).toBe('Ab-1_2');
    await api.waitFor('request completed');

    const mine = api.lines().filter((line) => line.requestId === 'Ab-1_2');
    expect(mine).toEqual([
      expect.objectContaining({
        level: 30,
        method: 'GET',
        path: '/nope',
        status: 404,
        durationMs: expect.any(Number),
      }),
    ]);
    expect(api.output()).not.toContain('hide-me');
  });

  it('makes its own ID when the one sent is not acceptable', async () => {
    const api = await start('main');
    await api.waitFor(STARTED);
    const longest = 'a'.repeat(64);
    const kept = await request(api.url).get('/nope').set('x-request-id', longest);
    expect(kept.headers['x-request-id']).toBe(longest);

    const refused = ['a'.repeat(65), 'a b', 'a.b', 'é', ''];
    const replies = await Promise.all(
      refused.map((sent) => request(api.url).get('/nope').set('x-request-id', sent)),
    );
    for (const res of replies) expect(res.headers['x-request-id']).toMatch(UUID);
  });

  it('leaves out a healthy health check', async () => {
    const api = await start('main');
    await api.waitFor(STARTED);
    expect((await request(api.url).get('/health?x=1')).status).toBe(200);
    await request(api.url).get('/nope');
    await api.waitFor('request completed');
    expect(api.lines().filter((line) => line.path !== undefined)).toMatchObject([{ path: '/nope' }]);
  });

  it('logs a failing health check, with the request ID on the warning too', async () => {
    const api = await start('main', { DATABASE_URL: 'postgresql://nobody:nothing@127.0.0.1:1/none' });
    await api.waitFor(STARTED);
    const res = await request(api.url).get('/health');
    expect(res.status).toBe(503);
    const requestId = res.headers['x-request-id'];
    await api.waitFor('request errored');

    expect(api.lines().filter((line) => line.requestId === requestId)).toMatchObject([
      { level: 40, context: 'HealthController', msg: 'Database check failed: ECONNREFUSED' },
      { level: 50, method: 'GET', path: '/health', status: 503 },
    ]);
    expect(api.output()).not.toMatch(/nobody|nothing/);
  });

  it('never has bodies, headers or the order page token', async () => {
    const api = await start('main');
    await api.waitFor(STARTED);
    const send = (path: string, body: string) =>
      request(api.url)
        .post(path)
        .set('authorization', 'Bearer hide-me')
        .set('cookie', 'session=hide-me')
        .set('content-type', 'application/json')
        .send(body);
    await send('/v1/order-page/hide-me', '{"note":"hide-me"}');
    await send('/v1/order-page/hide-me/more?t=hide-me', '{"password":"hide-me"}');
    await send('/nope', 'hide-me {not json');

    await vi.waitFor(() =>
      expect(api.lines().filter((line) => line.path !== undefined), api.output()).toMatchObject([
        { path: '/v1/order-page/[redacted]', status: 404 },
        { path: '/v1/order-page/[redacted]/more', status: 404 },
        { path: '/nope', status: 400 },
      ]),
    );
    expect(api.output()).not.toContain('hide-me');
  });

  it('keeps the startup messages, and still ends by the signal on SIGTERM', async () => {
    const api = await start('main');
    await api.waitFor(STARTED);
    expect(api.lines()).toContainEqual(
      expect.objectContaining({ context: 'NestFactory', msg: 'Starting Nest application...' }),
    );
    api.child.kill('SIGTERM');
    expect(await api.exited, api.output()).toEqual([null, 'SIGTERM']);
  });
});

describe('the log of slow queries', () => {
  const VALUE = 'WEB-hide-me-42';
  /** Asks for an order while its table is locked for `ms`. Every query on it waits for that. */
  async function askWhileLocked(ms: number) {
    const api = await start('main', { WEBSITE_API_KEY: 'test-website-key' });
    await api.waitFor(STARTED);
    const ask = () => request(api.url).get(`/v1/orders/${VALUE}`).set('x-api-key', 'test-website-key');
    expect((await ask()).status).toBe(404);
    const slow = () => api.lines().filter(({ msg }) => msg === 'Slow query');
    expect(slow()).toEqual([]);

    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query('BEGIN; LOCK TABLE "Order" IN ACCESS EXCLUSIVE MODE');
      const reply = ask().then(({ status }) => status);
      await sleep(ms);
      await client.query('ROLLBACK');
      return { status: await reply, slow };
    } finally {
      await client.end();
    }
  }

  it('has the SQL and the time of one that takes over 500 ms, and no value from it', async () => {
    const { status, slow } = await askWhileLocked(900);
    expect(status).toBe(404);
    await vi.waitFor(() => expect(slow()).toHaveLength(1));
    const [line] = slow();
    expect(line).toMatchObject({ level: 40, context: 'Database', sql: expect.any(String) });
    expect(line!.sql).toMatch(/SELECT .*"externalOrderId" = \$/s);
    expect(line!.durationMs).toBeGreaterThan(500);
    expect(line!.durationMs).toBeLessThan(5000);
    expect(JSON.stringify(line)).not.toContain('hide-me');
  });

  it('has one that PostgreSQL gave up on too', async () => {
    const { status, slow } = await askWhileLocked(3500);
    expect(status).toBe(500);
    await vi.waitFor(() => expect(slow()).toHaveLength(1));
    expect(slow()[0]!.durationMs).toBeGreaterThan(2900);
    expect(JSON.stringify(slow())).not.toContain('hide-me');
  });
});

describe('the worker log', () => {
  const add = (type: OutboxType, entityIds: string[]) =>
    testApp.db.runInTransaction((tx) =>
      testApp.app.get(OutboxService).add(tx, entityIds.map((entityId) => ({ type, entityId }))),
    );

  it('puts the job on every line logged while it runs, and ends with "Stopped"', async () => {
    await add('inbound.received', ['entity-a', 'entity-b']);
    await add('listing.publish_requested', ['entity-c']);
    const events = await testApp.db.outboxEvent.findMany();
    const worker = await start('worker', {}, './test/fixtures/logging-handlers.ts');

    const failure = 'listing.publish_requested entity-c failed, will try again: [redacted]';
    await worker.waitFor('service used for entity-a');
    await worker.waitFor('service used for entity-b');
    await worker.waitFor(failure);

    for (const { id, type, entityId } of events) {
      const job = { jobId: id, eventType: type, entityId };
      const messages =
        type === 'listing.publish_requested'
          ? [failure]
          : [`handling ${entityId}`, `service used for ${entityId}`];
      for (const msg of messages) {
        expect(worker.lines()).toContainEqual(expect.objectContaining({ msg, ...job }));
      }
    }
    // Lines from outside a job carry none of it.
    expect(worker.lines().filter((line) => line.context === 'NestFactory')).not.toContainEqual(
      expect.objectContaining({ jobId: expect.anything() }),
    );

    worker.child.kill('SIGTERM');
    expect(await worker.exited, worker.output()).toEqual([0, null]);
    expect(worker.lines().at(-1)).toMatchObject({ context: 'Worker', msg: 'Stopped' });
    expect(worker.output()).not.toContain('hide-me');
  });

  it('logs an error nothing caught, redacted, before it exits', async () => {
    const worker = await start('worker', {}, './test/fixtures/logging-handlers.ts');
    await worker.waitFor('ready to crash');
    worker.child.kill('SIGUSR2');

    expect(await worker.exited, worker.output()).toEqual([1, null]);
    expect(worker.lines().at(-1)).toMatchObject({
      level: 60,
      err: { message: 'crashed on [redacted]', password: '[redacted]' },
    });
    expect(worker.output()).not.toContain('hide-me');
  });
});

describe('database errors that quote an email', () => {
  const email = 'buyer@x.io';

  /** What the logger writes for `error`, after checking that the error itself holds the email. */
  function logged(error: unknown): string {
    expect(JSON.stringify([(error as Error).message, error])).toContain(email);
    let line = '';
    pino(redaction, { write: (written: string) => (line = written) }).error({ err: error });
    return line;
  }

  const failure = (query: Promise<unknown>) =>
    query.then(
      () => expect.unreachable(),
      (error: unknown) => error,
    );

  it('are redacted: a Prisma validation error', async () => {
    const data = { buyerEmail: email, token: 'hide-me', channel: 'NOWHERE' };
    const error = await failure(testApp.db.order.create({ data: data as never }));
    expect((error as Error).name).toBe('PrismaClientValidationError');
    const line = logged(error);
    expect(line).not.toMatch(/buyer@|hide-me/);
    expect(line).toContain('buyerEmail: \\"[redacted]\\"');
  });

  it('are redacted: a unique constraint error', async () => {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      const insert = () =>
        client.query(
          `INSERT INTO "User" (email, name, "passwordHash", role) VALUES ($1, 'a', 'b', 'ADMIN')`,
          [email],
        );
      await insert();
      const line = logged(await failure(insert()));
      expect(line).not.toContain('buyer@');
      expect(JSON.parse(line).err.detail).toBe('Key (email)=([redacted]) already exists.');
    } finally {
      await client.end();
    }
  });
});

describe.each(['main', 'worker'] as const)('startup of %s', (entry) => {
  it('logs why it failed, then exits', async () => {
    const failing = await start(entry, { VALKEY_URL: '' });
    const [code] = await failing.exited;
    expect(code).not.toBe(0);
    expect(failing.lines()).toContainEqual(
      expect.objectContaining({
        level: 50,
        err: expect.objectContaining({ message: 'Missing environment variable VALKEY_URL' }),
      }),
    );
  });

  it('logs only from LOG_LEVEL up', async () => {
    const quiet = await start(entry, { LOG_LEVEL: 'warn', VALKEY_URL: 'redis://127.0.0.1:1' });
    await vi.waitFor(() => expect(quiet.lines().length).toBeGreaterThan(0), 15_000);
    expect(quiet.lines().every((line) => line.level >= 40)).toBe(true);
  });

  it('stops with a clear error on an unknown LOG_LEVEL', async () => {
    const failing = await start(entry, { LOG_LEVEL: 'loud' });
    expect(await failing.exited, failing.output()).toEqual([1, null]);
    expect(failing.stderr()).toContain(
      'Invalid LOG_LEVEL "loud": use fatal, error, warn, info, debug, trace or silent',
    );
  });
});
