import { Logger } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { type FreezableProxy, startFreezableProxy } from './helpers/freezable-proxy.js';

describe('GET /health', () => {
  let testApp: TestApp;

  beforeAll(async () => {
    testApp = await startTestApp();
  });

  afterAll(async () => {
    await testApp?.close();
  });

  it('reports database and queue health', async () => {
    const res = await request(testApp.app.getHttpServer()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ database: 'ok', queue: 'ok' });
  });
});

describe.each([
  {
    down: 'database',
    env: { DATABASE_URL: 'postgresql://nobody:nothing@127.0.0.1:1/none' },
    body: { database: 'down', queue: 'ok' },
    reason: 'Database check failed: ECONNREFUSED',
  },
  {
    down: 'queue',
    env: { VALKEY_URL: 'redis://nobody:nothing@127.0.0.1:1' },
    body: { database: 'ok', queue: 'down' },
    reason: 'Queue check failed: MaxRetriesPerRequestError',
  },
])('GET /health with the $down unreachable', ({ env, body, reason }) => {
  let testApp: TestApp;

  beforeAll(async () => {
    testApp = await startTestApp(env);
  });

  afterAll(async () => {
    await testApp?.close();
  });

  it('answers 503, names the failing dependency and logs why without credentials', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const res = await request(testApp.app.getHttpServer()).get('/health');
    const logged = warn.mock.calls.flat().join('\n');
    warn.mockRestore();

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ code: 'UNHEALTHY', message: expect.any(String), details: body });
    expect(logged).toContain(reason);
    expect(logged).not.toMatch(/nobody|nothing|:\/\//);
  });
});

describe('GET /health with a frozen database', () => {
  let proxy: FreezableProxy;
  let testApp: TestApp;

  beforeAll(async () => {
    proxy = await startFreezableProxy(inject('postgresUrl'));
    testApp = await startTestApp({ DATABASE_URL: proxy.url });
  });

  afterAll(async () => {
    proxy?.close();
    await testApp?.close();
  });

  it('answers 503 within about 2 seconds', async () => {
    const get = () => request(testApp.app.getHttpServer()).get('/health');
    expect((await get()).status).toBe(200);

    proxy.freeze();
    const started = performance.now();
    const res = await get();
    expect(performance.now() - started).toBeLessThan(2500);
    expect(res.status).toBe(503);
    expect(res.body.details).toEqual({ database: 'down', queue: 'ok' });
  });

  it('gives back the connections of checks that timed out', async () => {
    const get = () => request(testApp.app.getHttpServer()).get('/health');
    const POOL_SIZE = 10;
    const each = Array.from({ length: POOL_SIZE });
    await Promise.all(each.map(() => testApp.db.$queryRaw`SELECT pg_sleep(0.2)::text`));

    // Only connections open now are stuck. New ones work, as after a failover.
    proxy.freeze();
    const stuck = await Promise.all(each.map(get));
    expect(stuck.map((res) => res.status)).toEqual(each.map(() => 503));

    expect((await get()).status).toBe(200);
  });
});
