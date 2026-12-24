import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestApp, type TestApp } from './helpers/containers.js';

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
  },
  {
    down: 'queue',
    env: { VALKEY_URL: 'redis://127.0.0.1:1' },
    body: { database: 'ok', queue: 'down' },
  },
])('GET /health with the $down unreachable', ({ env, body }) => {
  let testApp: TestApp;

  beforeAll(async () => {
    testApp = await startTestApp(env);
  });

  afterAll(async () => {
    await testApp?.close();
  });

  it('answers 503 and names the failing dependency', async () => {
    const res = await request(testApp.app.getHttpServer()).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toEqual(body);
  });
});
