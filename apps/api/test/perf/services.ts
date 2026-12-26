import { type INestApplicationContext, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';

/** Nothing leaves this process: no address here answers, and Valkey is never asked. */
const NOWHERE = {
  VALKEY_URL: 'redis://127.0.0.1:1',
  LOG_LEVEL: 'silent',
  PROVIDER_BASE_URL: 'http://127.0.0.1:1',
  PROVIDER_ACCOUNT_ID: 'perf',
  PROVIDER_SECRET: 'perf-only-secret',
  PROVIDER_WEBHOOK_SECRET: 'perf-only-secret',
  WEB_ORIGIN: 'http://localhost:3001',
  WEBSITE_API_KEY: 'perf-only-key',
  TOKEN_ENCRYPTION_KEY: 'dGVzdC1vbmx5LXRva2VuLWVuY3J5cHRpb24ta2V5ISE=',
  ORDER_PAGE_SECRET: 'perf-only-order-page-secret-32-chars',
  ORDER_PAGE_URL: 'http://localhost:3001/order',
  MARKETPLACE_GO_LIVE_AT: '2020-01-01T00:00:00Z',
  SHOPEE_BASE_URL: 'http://127.0.0.1:1',
  SHOPEE_PARTNER_ID: '1',
  SHOPEE_PARTNER_KEY: 'perf-only-key',
  SHOPEE_SHOP_ID: '1',
  SHOPEE_REFRESH_TOKEN: 'perf-only-token',
  SHOPEE_PUSH_URL: 'http://127.0.0.1:1',
  LAZADA_BASE_URL: 'http://127.0.0.1:1',
  LAZADA_AUTH_URL: 'http://127.0.0.1:1',
  LAZADA_APP_KEY: '1',
  LAZADA_APP_SECRET: 'perf-only-secret',
  LAZADA_REFRESH_TOKEN: 'perf-only-token',
  MAIL_URL: 'http://127.0.0.1:1',
};

export interface Services {
  /** As in main.ts, and as in worker.ts: each with its own pool and time limits. */
  api: INestApplicationContext;
  worker: INestApplicationContext;
  close: () => Promise<void>;
}

/** The modules of the API and of the worker, with nothing that runs by itself. */
export async function startServices(): Promise<Services> {
  Object.assign(process.env, NOWHERE);
  const { AppModule } = await import('../../src/app.module.js');
  const { WorkerModule } = await import('../../src/worker.module.js');
  const { JobQueues } = await import('../../src/outbox/queues.js');
  const { ValkeyService } = await import('../../src/valkey/valkey.service.js');
  const valkey = { ping: () => Promise.resolve() };
  const queues = { ...valkey, send: () => Promise.resolve(), all: [] };

  const api = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ValkeyService)
    .useValue(valkey)
    .compile();
  const worker = await Test.createTestingModule({ imports: [WorkerModule] })
    .overrideProvider(ValkeyService)
    .useValue(valkey)
    .overrideProvider(JobQueues)
    .useValue(queues)
    .compile();
  await worker.init();
  // The reconcile names every late order, each time.
  Logger.overrideLogger(false);
  return { api, worker, close: async () => void (await Promise.all([api.close(), worker.close()])) };
}
