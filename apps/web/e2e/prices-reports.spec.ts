import { expect, test } from '@playwright/test';
import { logIn } from './helpers.ts';

test('a price that breaks 7× names both variations, and is sent once it fits', async ({ page }) => {
  await logIn(page, 'operations');
  await page.getByRole('link', { name: 'Prices' }).click();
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
