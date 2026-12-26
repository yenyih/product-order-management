import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { qrImage } from '../lib/order-page.ts';
import {
  admin,
  logIn,
  mock,
  pageLinkOf,
  placeOrder,
  requestRefund,
  type TestOrder,
} from './helpers.ts';
import { LOGS } from './stack.ts';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

const qrCodes = async (orderNumber: string) =>
  ((await mock('_orders')) as { channelOrderNo: string; qrCode: string }[])
    .filter(({ channelOrderNo }) => channelOrderNo.includes(orderNumber))
    .map(({ qrCode }) => qrCode);

test('a buyer sees the QR codes on a phone, and nothing leaves the page', async ({ page }) => {
  const order = await placeOrder({ quantity: 2 });
  const link = await pageLinkOf(order);
  const asked: string[] = [];
  page.on('request', (request) => asked.push(request.url()));
  const problems: string[] = [];
  page.on('console', (message) => message.type() === 'error' && problems.push(message.text()));

  const response = await page.goto(link);
  expect(response!.headers()).toMatchObject({
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex, nofollow',
  });
  expect(response!.headers()['cache-control']).toContain('no-store');
  const images = page.getByRole('img', { name: /QR code/ });
  await expect(images).toHaveCount(2);
  const widths = await images.evaluateAll((all) =>
    all.map((each) => (each as HTMLImageElement).naturalWidth),
  );
  expect(Math.min(...widths)).toBeGreaterThan(0);

  await page.getByText('Install on this phone, by hand').first().click();
  const codes = await qrCodes(order.orderNumber);
  expect(codes).toHaveLength(2);
  const shown = await page.locator('details').first().innerText();
  expect(codes.filter((code) => shown.includes(code))).toHaveLength(1);

  const isTooWide = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  expect(isTooWide).toBe(false);
  const { origin } = new URL(link);
  expect(asked.filter((url) => !url.startsWith(origin) && !url.startsWith('data:'))).toEqual([]);
  // Only the page itself has the token in its address.
  const token = link.split('/').at(-1)!;
  expect(asked.filter((url) => url.includes(token))).toEqual([link]);
  expect(problems).toEqual([]);

  const logs = ['web', 'api', 'worker'].map((name) =>
    readFileSync(join(LOGS, `${name}.log`), 'utf8'),
  );
  for (const secret of [token, ...codes]) expect(logs.join('\n')).not.toContain(secret);
});

/** The code that the provider issued for each eSIM of an order, in the order of its eSIMs. */
async function codesByUnit(page: Page, order: TestOrder): Promise<string[]> {
  interface View {
    items: { units: { purchases: { channelOrderNo: string }[] }[] }[];
  }
  const { items } = await admin<View>(page, `/admin/orders/${order.id}`);
  const issued = (await mock('_orders')) as { channelOrderNo: string; qrCode: string }[];
  return items.flatMap(({ units }) =>
    units.map(({ purchases }) => {
      const { channelOrderNo } = purchases[0]!;
      return issued.find((each) => each.channelOrderNo === channelOrderNo)!.qrCode;
    }),
  );
}

/** What gives an eSIM away: its LPA text, the activation code in it, and its QR image. */
function secretsOf(code: string): string[] {
  const [, , activationCode] = code.split('$');
  expect(activationCode).toBeTruthy();
  return [code, activationCode!, qrImage(code).split(',')[1]!];
}

/** The HTML and every response of the buyer's page, after everything on it was opened. */
async function everythingSent(page: Page, link: string): Promise<string> {
  const bodies: Promise<string>[] = [];
  page.on('response', (response) => bodies.push(response.text()));
  await page.goto(link, { waitUntil: 'networkidle' });
  for (const summary of await page.getByText('Install on this phone, by hand').all()) {
    // One after the other, as a person would.
    // eslint-disable-next-line no-await-in-loop
    await summary.click();
  }
  const html = await page.content();
  return [html, ...(await Promise.all(bodies))].join('\n');
}

for (const [what, shown] of [
  ['held', 'On hold'],
  ['refunded', 'Refunded'],
] as const) {
  test(`nothing of a ${what} eSIM reaches the buyer’s page`, async ({ page, browser }) => {
    const order = await placeOrder({ quantity: 2 });
    const link = await pageLinkOf(order);
    const context = await browser.newContext();
    const staff = await context.newPage();
    await logIn(staff, 'admin');
    const [ready, gone] = await codesByUnit(staff, order);
    const refundId = await requestRefund(order, [order.unitIds[1]!]);
    if (what === 'refunded') {
      // Refused until the provider has been asked about the use.
      await expect(async () => {
        await admin(staff, `/admin/refunds/${refundId}/approve`, {
          lines: [{ unitId: order.unitIds[1], buyerRefundMyr: '0' }],
          usageUnknown: false,
        });
      }).toPass({ timeout: 30_000 });
    }
    await context.close();

    const sent = await everythingSent(page, link);
    await expect(page.getByText(shown, { exact: true })).toBeVisible();
    await expect(page.getByRole('img', { name: /QR code/ })).toHaveCount(1);
    for (const secret of secretsOf(ready!)) expect(sent).toContain(secret);
    for (const secret of secretsOf(gone!)) expect(sent).not.toContain(secret);
  });
}

test('a link that staff have ended opens nothing, and the new one does', async ({ page, browser }) => {
  const order = await placeOrder();
  const link = await pageLinkOf(order);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const staff = await context.newPage();
  await logIn(staff, 'operations');
  await staff.goto(`/orders/${order.id}`);
  await staff.getByRole('button', { name: 'End the link' }).click();
  await staff.getByRole('button', { name: 'End it and make a new one' }).click();
  const url = await staff.getByTestId('page-link').innerText();
  await context.close();

  expect((await page.goto(link))!.status()).toBe(404);
  await expect(page.getByRole('heading')).toHaveText('This link does not open anything');
  expect((await page.goto(url))!.status()).toBe(200);
  await expect(page.getByRole('img', { name: /QR code/ })).toHaveCount(1);
});

test('an unknown link says nothing about why', async ({ page }) => {
  for (const token of ['a'.repeat(43), 'short']) {
    // One after the other, in the same tab.
    // eslint-disable-next-line no-await-in-loop
    const response = await page.goto(`/order/${token}`);
    expect(response!.status()).toBe(404);
    // eslint-disable-next-line no-await-in-loop
    await expect(page.getByRole('heading')).toHaveText('This link does not open anything');
  }
});
