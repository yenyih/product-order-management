import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { expect, type Page } from '@playwright/test';
import { signProvider } from '../../../packages/domain/src/signature.ts';
import { SECRETS, WEBSITE_API_KEY } from './stack.ts';

/** USD 2.88 at the provider, MYR 17.28 here. */
export const PRODUCT = 'A-0047-ES-AU-K7-MQ-D-4D/60D-1GB';

export type Role = 'admin' | 'operations' | 'finance';

/** As the seed makes them, see .env.example. */
export const loginOf = (role: Role) => ({
  email: `${role}@example.com`,
  password: `local-only-${role}`,
});

export async function logIn(page: Page, role: Role): Promise<void> {
  const { email, password } = loginOf(role);
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
}

const api = async (path: string, body?: object) => {
  const response = await fetch(`${process.env.E2E_API_URL}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-api-key': WEBSITE_API_KEY, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (!response.ok)
    throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return response.json() as Promise<unknown>;
};

/** Makes the mock behave otherwise, see apps/mocks/src/main.ts. */
export const mock = async (path: string, body?: object) => {
  const response = await fetch(`${process.env.E2E_MOCKS_URL}/${path}`, {
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`The mock refused ${path}: ${await response.text()}`);
  return response.json() as Promise<unknown>;
};

export interface TestOrder {
  id: string;
  orderNumber: string;
  email: string;
  unitIds: string[];
}

interface OrderView {
  status: string;
  items: { units: { id: string }[] }[];
}

/** An order from our website, once it has `status`. */
export async function placeOrder({
  quantity = 1,
  sku = `WEB-${PRODUCT}`,
  status = 'DELIVERED',
}: { quantity?: number; sku?: string; status?: string } = {}): Promise<TestOrder> {
  const orderNumber = `E2E-${randomUUID().slice(0, 8)}`;
  const email = `${orderNumber.toLowerCase()}@example.com`;
  const { id } = (await api('/v1/orders', {
    orderId: orderNumber,
    buyerName: 'Aisyah Test',
    buyerEmail: email,
    paidAt: new Date().toISOString(),
    items: [{ lineId: '1', sku, quantity, unitPriceMyr: '17.28' }],
  })) as { id: string };
  const read = () => api(`/v1/orders/${orderNumber}`) as Promise<OrderView>;
  await expect.poll(async () => (await read()).status, { timeout: 30_000 }).toBe(status);
  const { items } = await read();
  return {
    id,
    orderNumber,
    email,
    unitIds: items.flatMap(({ units }) => units.map((unit) => unit.id)),
  };
}

/** An order on Shopee that has been delivered. Returns its number. */
export async function placeShopeeOrder(quantity = 1): Promise<string> {
  const items = [{ sku: `SHP-${PRODUCT}`, quantity }];
  const { id } = (await mock('_shopee/create', { items })) as { id: string };
  const isDelivered = async () => {
    const { messages } = (await mock('_shopee')) as { messages: { text: string }[] };
    return messages.some(({ text }) => text.includes(id));
  };
  await expect.poll(isDelivered, { timeout: 30_000 }).toBe(true);
  return id;
}

/** Opens an order from the list, once its page shows `text`. */
export async function openOrder(page: Page, orderNumber: string, text: string): Promise<void> {
  await expect(async () => {
    await page.goto(`/orders?search=${orderNumber}`);
    await page.getByRole('link', { name: orderNumber }).click();
    await expect(page.getByText(text).first()).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
}

/** The buyer asks for their money back on our website. Returns the refund's id. */
export async function requestRefund(
  { orderNumber }: TestOrder,
  unitIds: string[],
): Promise<string> {
  const { id } = (await api(`/v1/orders/${orderNumber}/refunds`, {
    requestKey: randomUUID(),
    unitIds,
    reason: 'My trip is cancelled',
  })) as { id: string };
  return id;
}

/** The link in the email to the buyer. */
export async function pageLinkOf({ email }: TestOrder): Promise<string> {
  const mails = (await mock('_mail')) as { to: string; text: string }[];
  const text = mails.find(({ to }) => to === email)?.text ?? '';
  const link = /http\S+\/order\/[\w-]{43}/.exec(text)?.[0];
  if (!link) throw new Error('No email with a link');
  return link;
}

/** What the API has, for whoever is logged in on `page`, as the page itself would ask. */
export const admin = <T>(
  page: Page,
  path: string,
  body?: object,
  method = body ? 'POST' : 'GET',
): Promise<T> =>
  page.evaluate(
    async ([path, body, method]) => {
      const response = await fetch(path!, {
        method,
        headers: body ? { 'content-type': 'application/json' } : {},
        body,
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${path} answered ${response.status}: ${text}`);
      return text ? (JSON.parse(text) as unknown) : null;
    },
    [path, body && JSON.stringify(body), method] as const,
  ) as Promise<T>;

/**
 * Runs SQL on the tests' own database, only to set a test up: to make time pass, as the system
 * gives some things up after 24 hours, and to learn what only the provider knows. Never to check
 * what was saved.
 */
export async function sql(statement: string): Promise<string> {
  const id = process.env.E2E_DATABASE_ID!;
  const psql = ['exec', id, 'psql', '-U', 'test', '-d', 'test', '-tAc', statement];
  return (await promisify(execFile)('docker', psql)).stdout;
}

/** The provider's signed event for an issued eSIM, as it sends it. */
export async function providerReportsIssued(channelOrderNo: string, orderNo: string) {
  const number = channelOrderNo.replace(/\W/g, '');
  const key = await sql(
    `SELECT "idempotencyKey" FROM "EsimPurchase" WHERE "channelOrderNo" = '${channelOrderNo}'`,
  );
  const event = {
    code: '0000',
    msg: 'success',
    timestamp: new Date().toISOString(),
    data: {
      eventType: 1,
      businessType: 'ESIM',
      idempotencyKey: key.trim(),
      orderInfo: {
        channelOrderNo,
        orderNo,
        iccid: `89${Date.now()}`,
        qrCode: `LPA:1$rsp.provider.example$LATE${number}`,
        imsi: `26${Date.now()}`,
        latestActivationTime: '2027-01-09T14:26:03Z',
      },
    },
  };
  const response = await fetch(`${process.env.E2E_API_URL}/webhooks/provider`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...event, sign: signProvider(event, SECRETS.PROVIDER_WEBHOOK_SECRET) }),
  });
  if (!response.ok) throw new Error(`The API refused the event: ${await response.text()}`);
}
