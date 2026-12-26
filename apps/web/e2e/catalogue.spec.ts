import { expect, test } from '@playwright/test';
import { logIn, sql } from './helpers.ts';

test('an admin checks the catalogue, and sees the cost that has changed', async ({ page }) => {
  // As if the provider had asked for more until now. No listing changes much with it.
  const code = (
    await sql(`SELECT "productCode" FROM "ProviderProduct" WHERE raw->>'productName' LIKE '%Vietnam 5GB/5 Days%'`)
  ).trim();
  await sql(`UPDATE "ProviderProduct" SET "netPriceUsd" = "netPriceUsd" + 0.01 WHERE "productCode" = '${code}'`);
  await logIn(page, 'admin');
  await page.getByRole('link', { name: 'Catalogue', exact: true }).click();
  // The worker has read it when it started.
  await expect(page.getByText(/Last checked with the provider: \d/)).toBeVisible();
  await page.getByRole('button', { name: 'Check now' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Check now' }).click();
  await expect(page.getByRole('status').filter({ hasText: '570 products read: 1 with a new cost' })).toBeVisible();

  await page.getByRole('link', { name: 'Cost changes' }).click();
  const change = page.getByRole('row').filter({ hasText: code });
  await expect(change).toContainText(/USD \d+\.\d\d/);
  await change.getByRole('link', { name: 'See its price' }).click();
  await expect(page.getByRole('heading', { name: 'Prices' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: code })).toBeVisible();
});

test('Operations sees what is sold and what is not listed, but no costs', async ({ page }) => {
  await logIn(page, 'operations');
  await page.goto('/catalogue');
  await page.getByLabel('Destination').selectOption({ label: 'Hong Kong & Macau' });
  await page.getByLabel('Type').selectOption({ label: 'Data plan' });
  await expect(page.getByRole('row').nth(1)).toContainText('Hong Kong & Macau');
  await expect(page.getByRole('row').nth(1)).toContainText('On sale');
  await expect(page.getByRole('columnheader', { name: 'Cost' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Cost changes' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check now' })).toHaveCount(0);

  await page.getByLabel('Channel').selectOption({ label: 'Lazada' });
  await expect(page.getByRole('columnheader', { name: 'Listing on Lazada' })).toBeVisible();
  await page.getByLabel('Listed on Lazada').selectOption({ label: 'No' });
  await expect(page.getByText('No product fits these filters.')).toBeVisible();
  await page.getByLabel('Listed on Lazada').selectOption({ label: 'Yes' });
  await expect(page.getByRole('row').nth(1)).toContainText('Hong Kong & Macau Data Plan');
  // Without a channel there is nothing to be listed on.
  await page.getByLabel('Channel').selectOption({ label: 'Any' });
  await expect(page).not.toHaveURL(/unlisted/);
});

test('Finance sees the costs, and that a check has failed', async ({ page }) => {
  await sql(`INSERT INTO "SyncCursor" (source, "lastPolledAt") VALUES ('PROVIDER:PRODUCTS', now())
    ON CONFLICT DO NOTHING`);
  await sql(`UPDATE "SyncCursor" SET "failedAt" = now() WHERE source = 'PROVIDER:PRODUCTS'`);
  await logIn(page, 'finance');
  await page.goto('/catalogue');
  await expect(page.getByRole('columnheader', { name: 'Cost' })).toBeVisible();
  await expect(page.getByText(/The check of .* failed/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check now' })).toHaveCount(0);
  await sql(`UPDATE "SyncCursor" SET "failedAt" = NULL WHERE source = 'PROVIDER:PRODUCTS'`);
});

test('Operations finds what Shopee still sells and the provider does not', async ({ page }) => {
  const product = `WHERE raw->>'productName' LIKE '%Vietnam 5GB/5 Days%'`;
  await sql(`UPDATE "ProviderProduct" SET "onSale" = false ${product}`);
  try {
    await logIn(page, 'operations');
    await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
    await page.getByRole('link', { name: /product on Shopee is no longer sold by the provider/ }).click();
    const rows = page.getByRole('row');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(1)).toContainText('Off sale');
    await rows.nth(1).getByRole('link').click();
    const warning = page.getByRole('region', { name: 'No longer sold by the provider' });
    await expect(warning).toContainText('5GB, 5 Days');
    await expect(warning).toContainText('Archive this listing');
  } finally {
    await sql(`UPDATE "ProviderProduct" SET "onSale" = true ${product}`);
  }
});
