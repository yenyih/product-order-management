import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { formatAmount } from '../lib/format.ts';
import { today } from '../lib/periods.ts';
import { admin, logIn, placeOrder, placeShopeeOrder, PRODUCT } from './helpers.ts';

test('a price that breaks 7× names both variations, and is sent once it fits', async ({ page }) => {
  await logIn(page, 'operations');
  await page.getByRole('link', { name: 'Prices', exact: true }).click();
  await page.getByRole('link', { name: 'Shopee' }).click();
  // The dearest of its listing, which sells from MYR 17.28 to MYR 113.88.
  await page.getByLabel('Destination').selectOption({ label: 'China' });
  await page.getByLabel('Part of the code or name').fill('12D');
  await page.getByRole('button', { name: 'Search' }).click();
  const row = page.getByRole('row').filter({ hasText: 'MYR 113.88' });
  await expect(row).toHaveCount(1);
  const code = await row.getByTestId('product-code').innerText();
  const field = page.getByRole('row').filter({ hasText: code }).getByRole('textbox');
  await field.fill('150');
  const bar = page.getByRole('region', { name: 'Unsaved prices' });
  await bar.getByRole('button', { name: 'Save prices' }).click();
  const alert = bar.getByRole('alert');
  await expect(alert).toContainText('China Daily 1GB/2GB/3GB, 4–12 Days');
  await expect(alert).toContainText('3GB, 12 Days');
  await expect(alert).toContainText('MYR 150.00');
  await expect(alert).toContainText('1GB, 4 Days');
  await expect(alert).toContainText('MYR 17.28');
  await expect(alert).toContainText('7 times');

  // What was typed is still there, and is put right.
  await expect(field).toHaveValue('150');
  await field.fill('115');
  // It takes a moment at the marketplace, so that both states are seen.
  await bar.getByRole('button', { name: 'Save prices' }).click();
  const changed = page.getByRole('row').filter({ hasText: code });
  await expect(changed).toContainText('Pending');
  await expect(changed).toContainText('Synced', { timeout: 40_000 });
  await expect(changed).toContainText('MYR 115.00');
});

/** The columns of a CSV by their names. */
async function readCsv(page: Page): Promise<Record<string, string>[]> {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download CSV' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^[\w-]+-to-\d{4}-\d\d-\d\d\.csv$/);
  const [head, ...lines] = readFileSync(await download.path(), 'utf8')
    .replace('\uFEFF', '')
    .trim()
    .split('\r\n')
    .map((line) => line.split(','));
  return lines.map((cells) => Object.fromEntries(head!.map((name, index) => [name, cells[index]!])));
}

const totals = (page: Page) => page.getByTestId('totals');

test('the profit of Shopee, and a CSV with the same total', async ({ page }) => {
  await placeOrder();
  await placeShopeeOrder(2);
  await logIn(page, 'finance');
  // Its figures are calculated a moment after the delivery.
  await expect
    .poll(
      async () => {
        const day = today();
        const path = `/admin/reports/profit?from=${day}&to=${day}&channel=SHOPEE`;
        return (await admin<{ totals: { orders: number } }>(page, path)).totals.orders;
      },
      { timeout: 30_000 },
    )
    .toBeGreaterThan(0);
  await page.getByRole('link', { name: 'Reports', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Profit by day' })).toBeVisible();
  await page.getByLabel('A row for each').selectOption({ label: 'Channel' });
  await expect(page.getByRole('row').filter({ hasText: 'Website' })).toBeVisible();
  await page.getByLabel('Channel').selectOption({ label: 'Shopee' });
  await expect(page.getByRole('row').filter({ hasText: 'Website' })).toHaveCount(0);
  await expect(page.getByRole('row').filter({ hasText: 'Shopee' })).toBeVisible();
  // Said in words, and not only by a colour.
  await expect(page.getByRole('main').getByText('Estimated', { exact: true })).toBeVisible();
  await expect(page.getByText('it can still change')).toBeVisible();

  const rows = await readCsv(page);
  const total = rows.at(-1)!;
  expect(total.name).toBe('Total');
  expect(rows.map(({ key }) => key)).toEqual(['SHOPEE', '']);
  await expect(totals(page)).toContainText(formatAmount(total.profitMyr!));
  await expect(totals(page)).toContainText(formatAmount(total.estimatedProfitMyr!));
  expect(Number(total.orders)).toBeGreaterThan(0);
});

test('a chart has its bars again after another grouping, and each id once', async ({ page }) => {
  await placeOrder();
  await placeShopeeOrder();
  await logIn(page, 'finance');
  await expect
    .poll(
      async () => {
        const path = `/admin/reports/profit?from=${today()}&to=${today()}&groupBy=channel`;
        const { rows } = await admin<{ rows: { orders: number }[] }>(page, path);
        return rows.filter(({ orders }) => orders > 0).length;
      },
      { timeout: 30_000 },
    )
    .toBeGreaterThan(1);
  await page.goto('/reports?groupBy=channel');
  const chart = page.getByRole('figure', { name: 'Profit, as a chart' });
  const bars = chart.locator('path');
  await expect(chart).toContainText('Shopee');
  await expect(bars).not.toHaveCount(0);

  const grouping = page.getByLabel('A row for each');
  await grouping.selectOption({ label: 'Destination' });
  await expect(chart).not.toContainText('Shopee');
  await expect(bars).not.toHaveCount(0);
  // Read before, so it is there at once, in the same chart.
  await grouping.selectOption({ label: 'Channel' });
  await expect(chart).toContainText('Shopee');
  await expect(bars).not.toHaveCount(0);
  await expect(
    page.getByRole('columnheader', { name: 'Profit, final and estimated (MYR)' }),
  ).toBeVisible();
  const ids = await chart.locator('[id]').evaluateAll((all) => all.map(({ id }) => id));
  expect(ids).toEqual([...new Set(ids)]);
});

test('days of a report are typed, and a shortcut brings others', async ({ page }) => {
  await logIn(page, 'admin');
  await page.goto('/reports');
  await expect(page.getByLabel('Period')).toHaveValue('LAST_30_DAYS');
  const from = page.getByLabel('From', { exact: true });
  await from.focus();
  await page.keyboard.type('11012026');
  const to = page.getByLabel('To', { exact: true });
  await to.focus();
  await page.keyboard.type('11302026');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/from=2026-11-01&to=2026-11-30/);
  await expect(page.getByText('Nothing was sold in this period.')).toBeVisible();
  // A row for each day, and those of the head and the total.
  await expect(page.getByRole('row')).toHaveCount(32);
  await expect(page.getByRole('row').nth(2)).toContainText('1 Nov 2026');

  // Away and back, to start with the month again.
  await from.focus();
  await to.focus();
  await page.keyboard.type('10012026');
  await page.keyboard.press('Enter');
  await expect(page.getByText('This day is before the first one')).toBeVisible();
  await expect(from).toHaveValue('2026-11-01');
  // A report always has a period, so there is nothing to clear.
  await expect(page.getByRole('button', { name: /^Clear (From|To)$/ })).toHaveCount(0);
  await page.getByLabel('Period').selectOption({ label: 'This year' });
  await expect(page).toHaveURL(new RegExp(`from=${today().slice(0, 4)}-01-01&to=${today()}`));
  await expect(page.getByRole('row').nth(1)).toBeVisible();
});

test('best sellers and refund rates, and the figures of a day by keyboard', async ({ page }) => {
  await placeOrder();
  await logIn(page, 'admin');
  await expect
    .poll(
      async () => {
        const path = `/admin/reports/profit?from=${today()}&to=${today()}`;
        return (await admin<{ totals: { orders: number } }>(page, path)).totals.orders;
      },
      { timeout: 30_000 },
    )
    .toBeGreaterThan(0);
  await page.goto('/reports');
  const chart = page.getByRole('group', { name: /Profit by day, as a chart/ });
  await chart.focus();
  await page.keyboard.press('End');
  await expect(chart).toContainText(/MYR −?[\d,]+\.\d\d profit/);
  await expect(chart).toContainText('estimated');

  await page.getByRole('link', { name: 'Refund rate' }).click();
  await expect(page.getByRole('heading', { name: 'Refund rate by day' })).toBeVisible();
  await expect(totals(page)).toContainText('%');
  const [first] = await readCsv(page);
  expect(first).toHaveProperty('refundRate');

  await page.getByRole('link', { name: 'Best sellers' }).click();
  await expect(page.getByRole('heading', { name: 'Best sellers by eSIMs sold' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: PRODUCT })).toBeVisible();
  await page.getByLabel('Best by').selectOption({ label: 'Profit' });
  await expect(page.getByRole('heading', { name: 'Best sellers by profit' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: PRODUCT })).toBeVisible();
});

test('Finance can’t open the settings, and Operations not the reports', async ({ page, browser }) => {
  await logIn(page, 'finance');
  await expect(page.getByRole('link', { name: 'Settings', exact: true })).toHaveCount(0);
  await page.goto('/settings');
  await expect(page.getByText('Only admins see and change the settings.')).toBeVisible();
  await expect(admin(page, '/admin/settings')).rejects.toThrow('answered 403');

  const context = await browser.newContext();
  const other = await context.newPage();
  await logIn(other, 'operations');
  await expect(other.getByRole('link', { name: 'Reports', exact: true })).toHaveCount(0);
  await other.goto('/reports');
  await expect(other.getByText('Only Finance and admins see the reports.')).toBeVisible();
  await context.close();
});
