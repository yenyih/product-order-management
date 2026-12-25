import { expect, test } from '@playwright/test';
import { logIn, placeOrder, requestRefund, sql } from './helpers.ts';

for (const role of ['admin', 'operations', 'finance'] as const) {
  test(`the dashboard for ${role}`, async ({ page }) => {
    const order = await placeOrder();
    await requestRefund(order, order.unitIds);
    await sql(`UPDATE "Listing" SET "limitBreach" = true WHERE id =
      (SELECT id FROM "Listing" WHERE channel = 'LAZADA' AND status = 'LIVE' ORDER BY id LIMIT 1)`);
    await logIn(page, role);
    await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
    const waiting = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Waiting for someone' }) });
    await expect(waiting.getByRole('link', { name: /over a limit/ })).toBeVisible();

    // Only an admin decides about a refund, so it waits for no one else.
    const refunds = waiting.getByRole('link', { name: /refunds? needs? you/ });
    if (role === 'admin') await expect(refunds).toBeVisible();

    const profit = page.getByRole('heading', { name: 'The last 30 days' });
    if (role === 'operations') {
      await expect(profit).toHaveCount(0);
      await expect(page.getByRole('main')).not.toContainText('MYR');
    } else {
      await expect(profit).toBeVisible();
      await expect(page.getByText('Final profit')).toBeVisible();
      await expect(page.getByText('Estimated profit')).toBeVisible();
      await expect(page.getByText(/\d of \d+ eSIMs/)).toBeVisible();
      await expect(page.getByRole('group', { name: /Profit by day, as a chart/ })).toBeVisible();
    }

    // Each line leads to the list with as many.
    const link = waiting.getByRole('link', { name: /over a limit/ });
    const number = Number(/\d+/.exec(await link.innerText())![0]);
    await link.click();
    await expect(page.getByRole('heading', { name: 'Listings' })).toBeVisible();
    await expect(page.getByLabel('Over a limit')).toHaveValue('true');
    await expect(page.getByRole('row')).toHaveCount(number + 1);
    await sql(`UPDATE "Listing" SET "limitBreach" = false`);
  });
}
