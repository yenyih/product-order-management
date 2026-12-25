import { expect, test } from '@playwright/test';
import { logIn, pageLinkOf, placeOrder, requestRefund } from './helpers.ts';

test('an admin settles a website refund, and the buyer can no longer see its QR code', async ({
  page,
}) => {
  const order = await placeOrder({ quantity: 2 });
  const link = await pageLinkOf(order);
  await requestRefund(order, [order.unitIds[0]!]);

  await logIn(page, 'admin');
  await page.getByRole('link', { name: 'Refunds', exact: true }).click();
  // The list of orders has a link with this number too.
  await expect(page.getByRole('heading', { name: 'Refunds' })).toBeVisible();
  await page.getByRole('link', { name: order.orderNumber }).click();
  await expect(page.getByText('Not activated', { exact: true })).toBeVisible();
  await expect(page.getByText('may have saved the QR code')).toBeVisible();

  await page.getByLabel('Refund to the buyer (MYR)').fill('17.28');
  await page.getByRole('button', { name: 'Approve refund' }).click();
  await expect(page.getByTestId('refund-status')).toHaveText('Approved');

  await page.getByLabel('Payment reference').fill('BANK-0001');
  await page.getByRole('button', { name: 'Mark buyer as refunded' }).click();
  await expect(page.getByTestId('refund-status')).toHaveText('Buyer refunded');

  await page.getByLabel('Provider credit (USD)').fill('0');
  await page.getByRole('button', { name: 'Record credit' }).click();
  await expect(page.getByTestId('refund-status')).toHaveText('Closed');
  await expect(page.getByText('may have saved the QR code')).toBeVisible();

  await page.goto(link);
  await expect(page.getByText('Refunded', { exact: true })).toBeVisible();
  // The other eSIM of the order is still there.
  await expect(page.getByRole('img', { name: /QR code/ })).toHaveCount(1);
});

test('someone from Operations sees the refund but cannot approve it', async ({ page }) => {
  const order = await placeOrder();
  const refundId = await requestRefund(order, order.unitIds);

  await logIn(page, 'operations');
  await page.goto(`/refunds/${refundId}`);
  await expect(page.getByText('Not activated', { exact: true })).toBeVisible();
  await expect(page.getByText('An admin decides about this refund')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve refund' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reject' })).toHaveCount(0);
});
