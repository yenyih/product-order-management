import { type MockOptions, type Mocks, startMocks } from '../../../mocks/src/main.js';

export interface TestProviderMock extends Mocks {
  /** Applies `behaviour` to the next `count` calls of `target`, as `POST /_scenario` does. */
  scenario: (target: string, behaviour: string, count?: number) => Promise<void>;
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
 * Starts the mocks on a random port and points the client and the mailer at them: create those, or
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
  });
  const before = process.env.PROVIDER_BASE_URL;
  process.env.PROVIDER_BASE_URL = `${mocks.url}/openapi`;
  const mailBefore = process.env.MAIL_URL;
  process.env.MAIL_URL = `${mocks.url}/mail`;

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
      process.env.PROVIDER_BASE_URL = before;
      process.env.MAIL_URL = mailBefore;
    },
  };
}
