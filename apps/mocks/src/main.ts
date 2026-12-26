import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LazadaMock, type LazadaOptions } from './lazada.js';
import {
  type MarketplaceMock,
  type MarketplaceOptions,
  parseObject,
  type SampleOrder,
} from './marketplace.js';
import { type CatalogueRow, ProviderMock, type ProviderOptions } from './provider.js';
import { type Scenario, Scenarios } from './scenarios.js';
import { ShopeeMock, type ShopeeOptions } from './shopee.js';

// The fake provider, mail service and marketplaces on one port. Keep it free of frameworks.

export interface MockOptions extends ProviderOptions {
  /** 0 picks a free one. */
  port: number;
  host: string;
  shopee: Partial<ShopeeOptions>;
  lazada: Partial<LazadaOptions>;
  /** Of both marketplaces. Those of the website are left out. */
  sampleOrders: SampleOrder[];
}

export interface Mocks {
  /** The APIs are under `/openapi`, `/shopee` and `/lazada/rest`, the controls at the top. */
  url: string;
  close: () => Promise<void>;
}

const CATALOGUE = new URL('../../../data/provider-products.json', import.meta.url);
const SAMPLE_ORDERS = new URL('../../../data/sample-orders.json', import.meta.url);

async function catalogueRows(file: string | URL): Promise<CatalogueRow[]> {
  const json = JSON.parse(await readFile(file, 'utf8')) as { data: { list: CatalogueRow[] } };
  return json.data.list;
}

async function readText(request: IncomingMessage): Promise<string | undefined> {
  let text = '';
  try {
    for await (const chunk of request) text += chunk;
    return text;
  } catch {
    // The caller dropped the connection, which must not end the process.
    return undefined;
  }
}

function readJson(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    const json: unknown = JSON.parse(text || '{}');
    return typeof json === 'object' && json !== null ? { ...json } : undefined;
  } catch {
    return undefined;
  }
}

export async function startMocks(
  options: Partial<MockOptions> & Pick<MockOptions, 'accountId' | 'secret'>,
): Promise<Mocks> {
  const { port = 0, host = '127.0.0.1' } = options;
  const scenarios = new Scenarios();
  const products = options.products ?? (await catalogueRows(CATALOGUE));
  const provider = new ProviderMock(
    {
      webhookDelayMs: 500,
      webhookRetryMs: 5000,
      eventRetryDelaysMs: [30_000, 60_000, 600_000],
      tokenTtlSeconds: 86_400,
      balanceUsd: '100000.00',
      ...options,
      products,
    },
    scenarios,
  );

  const marketplaceDefaults: MarketplaceOptions = {
    pushRetryDelaysMs: [300_000, 1_800_000, 10_800_000],
    accessTokenTtlSeconds: 4 * 3600,
    refreshToken: 'mock-refresh-token',
    sampleOrders: options.sampleOrders,
  };
  const marketplaces: Record<string, MarketplaceMock> = {
    shopee: new ShopeeMock(
      products,
      { ...marketplaceDefaults, partnerId: '1', partnerKey: 'mock', shopId: '1', ...options.shopee },
      scenarios,
    ),
    lazada: new LazadaMock(
      products,
      {
        ...marketplaceDefaults,
        pushRetryDelaysMs: Array<number>(12).fill(1_800_000),
        accessTokenTtlSeconds: 10 * 24 * 3600,
        appKey: '1',
        appSecret: 'mock',
        ...options.lazada,
      },
      scenarios,
    ),
  };

  /** Every mail taken, oldest first. */
  const mails: unknown[] = [];

  const controls: Record<string, (body: Record<string, unknown>) => string | undefined> = {
    'POST /_scenario': (body) => scenarios.add(body as unknown as Scenario),
    'POST /_scenario/clear': () => {
      scenarios.clear();
      return undefined;
    },
    'POST /_reset': () => {
      scenarios.clear();
      provider.reset();
      Object.values(marketplaces).forEach((marketplace) => marketplace.reset());
      mails.length = 0;
      return undefined;
    },
    'POST /_webhooks/repeat': ({ channelOrderNo }) => provider.repeatWebhook(channelOrderNo),
    'POST /_orders/status': ({ orderNo, status }) => provider.changeStatus(orderNo, status),
  };

  const server = createServer(async (request, response) => {
    const send = (status: number, body: unknown) =>
      response
        .writeHead(status, { 'Content-Type': 'application/json;charset=UTF-8' })
        .end(JSON.stringify(body));
    const route = `${request.method} ${request.url}`;
    if (route === 'GET /health') return send(200, { status: 'ok' });
    if (route === 'GET /_orders') return send(200, provider.list());
    if (route === 'GET /_webhooks') return send(200, provider.webhooks());
    if (route === 'GET /_mail') return send(200, mails);

    // `/_shopee` shows all of its state, and `/_shopee/create` and the like change it.
    const [, isControl, name = '', rest = ''] = /^\/(_?)(\w+)([^?]*)/.exec(request.url!) ?? [];
    const marketplace = marketplaces[name];
    if (marketplace && route === `GET /_${name}`) return send(200, marketplace.state());

    const text = await readText(request);
    if (marketplace) {
      if (isControl) {
        const reply = marketplace.control(rest.slice(1), parseObject(text ?? ''));
        return reply ? send('error' in reply ? 400 : 200, reply) : send(404, { error: 'not found' });
      }
      const { searchParams } = new URL(request.url!, 'http://mock');
      const call = { method: request.method!, path: rest, query: searchParams, text: text ?? '' };
      const reply = marketplace.call(call);
      if (reply === 'hang') return;
      return reply ? send(reply.status, reply.body) : send(404, { error: 'not found' });
    }

    const body = readJson(text);
    const control = controls[route];
    if (control) {
      const problem = body ? control(body) : 'the body is not a JSON object';
      return problem ? send(400, { error: problem }) : send(200, {});
    }
    if (route === 'POST /mail') {
      if (!body) return send(400, { error: 'the body is not a JSON object' });
      if (scenarios.take('mail') === 'fail') return send(500, { error: 'mail failed' });
      mails.push(body);
      return send(200, {});
    }
    if (request.method === 'POST' && request.url?.startsWith('/openapi/')) {
      const path = request.url.slice('/openapi/'.length);
      // A body that isn't JSON has every parameter missing.
      const reply = await provider.call(path, body ?? {}, request.headers.authorization);
      // Left open: the caller gives up first, and closing the server drops it.
      if (reply === 'hang') return;
      if (reply) return send(200, reply);
    }
    send(404, { error: 'not found' });
  }).listen(port, host);
  await once(server, 'listening');

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      provider.reset();
      Object.values(marketplaces).forEach((marketplace) => marketplace.reset());
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

if (import.meta.main) {
  const env = (name: string) => {
    const value = process.env[name];
    if (!value) throw new Error(`Missing environment variable ${name}`);
    return value;
  };
  const mocks = await startMocks({
    accountId: env('PROVIDER_ACCOUNT_ID'),
    secret: env('PROVIDER_SECRET'),
    webhookUrl: process.env.PROVIDER_WEBHOOK_URL,
    shopee: {
      partnerId: env('SHOPEE_PARTNER_ID'),
      partnerKey: env('SHOPEE_PARTNER_KEY'),
      shopId: env('SHOPEE_SHOP_ID'),
      refreshToken: env('SHOPEE_REFRESH_TOKEN'),
      pushUrl: process.env.SHOPEE_PUSH_URL,
    },
    lazada: {
      appKey: env('LAZADA_APP_KEY'),
      appSecret: env('LAZADA_APP_SECRET'),
      refreshToken: env('LAZADA_REFRESH_TOKEN'),
      pushUrl: process.env.LAZADA_PUSH_URL,
    },
    webhookDelayMs: Number(process.env.MOCK_WEBHOOK_DELAY_MS ?? '500'),
    // Not PORT: under `pnpm dev` the root .env sets that for the API.
    port: Number(process.env.MOCKS_PORT ?? '4000'),
    host: '0.0.0.0',
    sampleOrders: JSON.parse(
      await readFile(process.env.MOCK_SAMPLE_ORDERS_FILE || SAMPLE_ORDERS, 'utf8'),
    ) as SampleOrder[],
    ...(process.env.MOCK_CATALOGUE_FILE && {
      products: await catalogueRows(process.env.MOCK_CATALOGUE_FILE),
    }),
  });
  console.log(`Mocks listening on ${mocks.url}`);
  const stop = () => void mocks.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
