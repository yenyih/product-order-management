import { type MockOptions, type Mocks, startMocks } from '../../../mocks/src/main.js';

export type MarketplaceName = 'shopee' | 'lazada';

/** What the mock of a marketplace holds (apps/mocks/src/marketplace.ts). */
export interface MarketplaceState {
  orders: {
    id: string;
    state: string;
    items: { itemId: string; skuId: string; sku: string; price: string; lines: { id: string }[] }[];
  }[];
  calls: string[];
  pushes: { status: number | null; body: string }[];
  prices: Record<string, string>;
  published: Record<string, unknown>;
  /** All items, also the seed's. */
  items: Record<string, { title: string; onSale: boolean }>;
  confirmed: string[];
  messages: { buyerId: string; text: string }[];
  listings: { itemId: string; skuId: string; sku: string; price: string }[];
}

export interface TestProviderMock extends Mocks {
  /** `create`, `change`, `refund`, `push` or `empty`: returns the new order's or refund's id. */
  marketplace: (name: MarketplaceName, action: string, body: object) => Promise<string>;
  marketplaceState: (name: MarketplaceName) => Promise<MarketplaceState>;
  /** Applies `behaviour` to the next `count` calls of `target`, as `POST /_scenario` does. */
  scenario: (target: string, behaviour: string, count?: number) => Promise<void>;
  /** Drops the scenarios that are left, and keeps everything else. */
  clearScenarios: () => Promise<void>;
  /** Moves an order on, and sends the matching events. */
  changeStatus: (orderNo: string, status: 'installed' | 'activated' | 'used_up') => Promise<void>;
  orders: () => Promise<
    {
      orderNo: string;
      channelOrderNo: string;
      idempotencyKey: string;
      productCode: string;
      latestActivationTime: string;
      profileStatus: string;
      iccid?: string;
      qrCode?: string;
      imsi?: string;
    }[]
  >;
  /** The emails it was sent, oldest first. */
  mails: () => Promise<{ to: string; subject: string; text: string }[]>;
  reset: () => Promise<void>;
}

/**
 * Starts the mocks on a random port and points the clients and the mailer at them: create those, or
 * the worker, after this. It sends no webhooks unless `webhookUrl` is given.
 */
export async function startTestProvider(
  options: Partial<MockOptions> = {},
): Promise<TestProviderMock> {
  const mocks = await startMocks({
    accountId: process.env.PROVIDER_ACCOUNT_ID!,
    secret: process.env.PROVIDER_SECRET!,
    webhookDelayMs: 10,
    ...options,
    shopee: {
      partnerId: process.env.SHOPEE_PARTNER_ID!,
      partnerKey: process.env.SHOPEE_PARTNER_KEY!,
      shopId: process.env.SHOPEE_SHOP_ID!,
      refreshToken: process.env.SHOPEE_REFRESH_TOKEN!,
      pushRetryDelaysMs: [],
      ...options.shopee,
    },
    lazada: {
      appKey: process.env.LAZADA_APP_KEY!,
      appSecret: process.env.LAZADA_APP_SECRET!,
      refreshToken: process.env.LAZADA_REFRESH_TOKEN!,
      pushRetryDelaysMs: [],
      ...options.lazada,
    },
  });
  const addresses = {
    PROVIDER_BASE_URL: `${mocks.url}/openapi`,
    MAIL_URL: `${mocks.url}/mail`,
    SHOPEE_BASE_URL: `${mocks.url}/shopee`,
    LAZADA_BASE_URL: `${mocks.url}/lazada/rest`,
    LAZADA_AUTH_URL: `${mocks.url}/lazada/rest`,
  };
  const before = Object.fromEntries(
    Object.keys(addresses).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, addresses);

  const control = async (path: string, body?: object) => {
    const response = await fetch(`${mocks.url}/${path}`, {
      method: body ? 'POST' : 'GET',
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Mock refused ${path}: ${await response.text()}`);
    return response.json() as Promise<unknown>;
  };

  return {
    url: mocks.url,
    scenario: async (target, behaviour, count = 1) => {
      await control('_scenario', { target, behaviour, count });
    },
    clearScenarios: async () => {
      await control('_scenario/clear', {});
    },
    marketplace: async (name, action, body) => {
      const reply = (await control(`_${name}/${action}`, body)) as { id?: string };
      return reply.id ?? '';
    },
    marketplaceState: (name) => control(`_${name}`) as Promise<MarketplaceState>,
    changeStatus: async (orderNo, status) => {
      await control('_orders/status', { orderNo, status });
    },
    orders: () => control('_orders') as ReturnType<TestProviderMock['orders']>,
    mails: () => control('_mail') as ReturnType<TestProviderMock['mails']>,
    reset: async () => {
      await control('_reset', {});
    },
    close: async () => {
      await mocks.close();
      Object.assign(process.env, before);
    },
  };
}
