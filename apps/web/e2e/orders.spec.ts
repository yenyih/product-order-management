import { expect, test } from '@playwright/test';
import {
  logIn,
  mock,
  openOrder,
  placeOrder,
  placeShopeeOrder,
  PRODUCT,
  requestRefund,
} from './helpers.ts';

test('Operations buys again after a purchase failed', async ({ page }) => {
  await mock('_scenario', { target: 'create', behaviour: 'issue_fail:4010' });
  const order = await placeOrder({ status: 'NEEDS_ATTENTION' });

  await logIn(page, 'operations');
  await page.getByLabel('Full order number or email').fill(order.orderNumber);
  await page.getByRole('button', { name: 'Search' }).click();
  // Other tests have failed purchases too.
  const row = page.getByRole('row').filter({ hasText: order.orderNumber });
  await expect(row.getByRole('cell', { name: 'Buy again: a purchase failed' })).toBeVisible();
  await page.getByRole('link', { name: order.orderNumber }).click();

  await expect(page.getByText('our balance at the provider is too low')).toBeVisible();
  await page.getByRole('button', { name: 'Buy again' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Buy again' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByTestId('order-status')).toHaveText('Delivered');
  // Costs and profit are not for Operations.
  await expect(page.getByRole('heading', { name: 'Profit' })).toHaveCount(0);
  await expect(page.getByText(/USD/)).toHaveCount(0);
});

test('Operations finds the product of an item we do not know', async ({ page }) => {
  const order = await placeOrder({ sku: 'WEB-NO-SUCH-PRODUCT', status: 'NEEDS_ATTENTION' });
  await logIn(page, 'operations');
  await page.goto(`/orders/${order.id}`);
  await page.getByRole('button', { name: 'Choose the product' }).click();

  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Find a product').fill(PRODUCT);
  await dialog.getByLabel('Find a product').press('Enter');
  await dialog.getByRole('radio').check();
  await dialog.getByRole('button', { name: /^Use / }).click();
  await expect(page.getByText('1 eSIM ordered from the provider')).toBeVisible();
  await expect(page.getByTestId('order-status')).toHaveText('Delivered');
});

test('Finance sees where the profit comes from, and cannot change the order', async ({ page }) => {
  const order = await placeOrder();
  await logIn(page, 'finance');
  // The worker calculates the profit after the delivery, and the page doesn't ask for it again.
  await expect(async () => {
    await page.goto(`/orders/${order.id}`);
    await expect(page.getByTestId('profit-state')).toHaveText('Final', { timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(
    page.getByText('What the buyer paid, less 0% payment fee and refunds'),
  ).toBeVisible();
  // 17.28 paid, and USD 2.88 at 4.00.
  await expect(page.getByText('MYR 11.52')).toBeVisible();
  await expect(page.getByText('MYR 5.76').first()).toBeVisible();
  await expect(page.getByRole('main').getByRole('button')).toHaveCount(0);
});

test('a refusal keeps what was entered, and offers to look again', async ({ page, browser }) => {
  const order = await placeOrder();
  const refundId = await requestRefund(order, order.unitIds);
  await logIn(page, 'admin');
  await page.goto(`/refunds/${refundId}`);
  const amount = page.getByLabel('Refund to the buyer (MYR)');
  await amount.fill('17.29');
  await page.getByRole('button', { name: 'Approve refund' }).click();
  const alert = page.getByRole('main').getByRole('alert');
  await expect(alert).toContainText('This is more than the buyer paid for the unit.');
  await expect(amount).toHaveValue('17.29');

  // Meanwhile someone else rejects it.
  const other = await browser.newContext();
  const colleague = await other.newPage();
  await logIn(colleague, 'admin');
  await colleague.goto(`/refunds/${refundId}`);
  await colleague.getByRole('button', { name: 'Reject' }).click();
  await colleague.getByLabel('Reason').fill('The buyer changed their mind');
  await colleague.getByRole('button', { name: 'Reject refund' }).click();
  await expect(colleague.getByTestId('refund-status')).toHaveText('Rejected');
  await other.close();

  await amount.fill('10');
  await page.getByRole('button', { name: 'Approve refund' }).click();
  await expect(alert).toContainText('This refund is decided already.');
  await expect(amount).toHaveValue('10');
  await alert.getByRole('button', { name: 'Reload' }).click();
  await expect(page.getByTestId('refund-status')).toHaveText('Rejected');
  await expect(page.getByRole('button', { name: 'Approve refund' })).toHaveCount(0);
});

test('settling something covers only what was on the screen', async ({ page }) => {
  const orderNumber = await placeShopeeOrder();
  const change = (buyerName: string) => mock('_shopee/change', { id: orderNumber, buyerName });
  await change('Another Name');
  await logIn(page, 'operations');
  await openOrder(page, orderNumber, 'Compare with the marketplace');
  await page.getByRole('button', { name: 'Mark as settled' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/^Noticed/)).toHaveCount(1);

  // Shopee reports something else again, and the open dialog doesn't know.
  await change('A Third Name');
  const other = await page.context().newPage();
  await openOrder(other, orderNumber, '2 times');
  await other.close();

  await dialog.getByRole('button', { name: 'Mark as settled' }).click();
  await expect(dialog.getByRole('alert')).toContainText('This has changed since you opened it');
  await dialog.getByRole('button', { name: 'Reload' }).click();
  await expect(dialog.getByText(/^Noticed/)).toHaveCount(2);
  await dialog.getByRole('button', { name: 'Mark as settled' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('order-status')).toHaveText('Delivered');
});

test('Operations confirms which eSIM Shopee refunds', async ({ page }) => {
  const orderNumber = await placeShopeeOrder(2);
  await mock('_shopee/refund', { orderId: orderNumber, quantity: 1 });
  await logIn(page, 'operations');
  await openOrder(page, orderNumber, 'Confirm which eSIM is refunded');
  await page.getByRole('link', { name: 'Open the refund' }).click();

  const boxes = page.getByRole('checkbox');
  await expect(boxes.first()).toBeChecked();
  await boxes.first().uncheck();
  await expect(page.getByRole('button', { name: 'Confirm the eSIMs' })).toBeDisabled();
  await boxes.last().check();
  await page.getByRole('button', { name: 'Confirm the eSIMs' }).click();
  await expect(page.getByText('Confirmed: this refund is about eSIM 2.')).toBeVisible();
  await expect(page.getByText('The marketplace decides about this refund')).toBeVisible();
});
