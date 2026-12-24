import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { mock, pageLinkOf, placeOrder, requestRefund } from './helpers.ts';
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

test('an eSIM that is on hold has no QR code', async ({ page }) => {
  const order = await placeOrder({ quantity: 2 });
  await requestRefund(order, [order.unitIds[1]!]);
  await page.goto(await pageLinkOf(order));
  await expect(page.getByText('On hold', { exact: true })).toBeVisible();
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
