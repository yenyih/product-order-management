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
  await page.getByRole('link', { name: 'Orders', exact: true }).click();
  await page.getByLabel('Full order number or email').fill(order.orderNumber);
  await page.getByRole('button', { name: 'Search' }).click();
  // Other tests have failed purchases too.
  const row = page.getByRole('row').filter({ hasText: order.orderNumber });
  await expect(row.getByRole('cell', { name: 'Buy again: a purchase failed' })).toBeVisible();
  await page.getByRole('link', { name: order.orderNumber }).click();

  await expect(
    page.getByText('our balance at the provider is too low. Top it up, then buy again'),
  ).toBeVisible();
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
  await page.goto(`/orders/${order.id}`);
  // The worker calculates it after the delivery, and the page looks again until it has.
  await expect(page.getByTestId('profit-state')).toHaveText('Final');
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

/** As the seller does it in Shopee's Seller Centre. */
const cancelOne = (orderNumber: string) =>
  mock('_shopee/change', {
    id: orderNumber,
    itemExtra: { cancelled_qty: 1 },
    // Pushes of one second about one order count as the same.
    updatedAt: Math.floor(Date.now() / 1000) + 5,
  });

test('a failed eSIM that Shopee has cancelled is not offered to buy again', async ({ page }) => {
  await mock('_scenario', { target: 'create', behaviour: 'fail:4013' });
  const orderNumber = await placeShopeeOrder(2);
  await logIn(page, 'operations');
  await openOrder(page, orderNumber, 'Buy again: a purchase failed');
  await expect(page.getByRole('button', { name: 'Buy again' })).toHaveCount(1);
  await cancelOne(orderNumber);
  await openOrder(page, orderNumber, 'The marketplace has cancelled 1 of these 2 eSIMs.');
  await expect(page.getByTestId('order-status')).toHaveText('Delivered');
  await expect(page.getByRole('heading', { name: 'What to do' })).toHaveCount(0);
  await expect(page.getByText('Buy again')).toHaveCount(0);
});

test('staff say which of the bought eSIMs Shopee has cancelled, and settle it', async ({ page }) => {
  const orderNumber = await placeShopeeOrder(2);
  await cancelOne(orderNumber);
  await logIn(page, 'admin');
  await openOrder(page, orderNumber, 'Confirm which eSIM is refunded');
  await expect(page.getByText('Buy again')).toHaveCount(0);
  await page.getByRole('link', { name: 'Open the refund' }).first().click();
  await expect(page.getByRole('button', { name: 'Reject' })).toHaveCount(0);
  await page.getByRole('checkbox').first().uncheck();
  await page.getByRole('checkbox').last().check();
  await page.getByRole('button', { name: 'Confirm the eSIMs' }).click();
  await expect(page.getByText('Confirmed: this refund is about eSIM 2.')).toBeVisible();

  await expect(page.getByText('This was cancelled after we bought.')).toBeVisible();
  await page.getByRole('button', { name: /^All of it/ }).click();
  await page.getByRole('button', { name: 'Approve refund' }).click();
  await expect(page.getByTestId('refund-status')).toHaveText('Buyer refunded');
  await page.getByLabel('Provider credit (USD)').fill('1.00');
  await page.getByRole('button', { name: 'Record credit' }).click();
  await expect(page.getByTestId('refund-status')).toHaveText('Closed');
  await openOrder(page, orderNumber, 'The marketplace has cancelled 1 of these 2 eSIMs.');
  await expect(page.getByTestId('order-status')).toHaveText('Delivered');
});

test('while the provider contradicts itself, nothing says to buy again', async ({ page }) => {
  await mock('_scenario', { target: 'create', behaviour: 'issue_fail:4010' });
  const order = await placeOrder({ status: 'NEEDS_ATTENTION' });
  await logIn(page, 'admin');
  // The real answers, with a conflict added: the mock provider never contradicts itself.
  const conflict = { code: 'ESIM_CONFLICT', explanation: 'Two eSIMs.', facts: [], actions: [] };
  await page.route(/\/admin\/orders\?/, async (route) => {
    const response = await route.fetch();
    const { items, ...rest } = (await response.json()) as { items: { attention: string[] }[] };
    for (const { attention } of items) attention.push('ESIM_CONFLICT');
    await route.fulfill({ response, json: { ...rest, items } });
  });
  await page.route(`**/admin/orders/${order.id}`, async (route) => {
    const response = await route.fetch();
    const { attention, ...rest } = (await response.json()) as { attention: object[] };
    // As once its item is cancelled: a failed purchase can't be settled before that.
    const failed = attention.map((each) => ({ ...each, actions: ['acknowledge'] }));
    await route.fulfill({ response, json: { ...rest, attention: [...failed, conflict] } });
  });
  await page.route(`**/admin/orders/${order.id}/acknowledge`, (route) =>
    route.fulfill({
      status: 409,
      json: { code: 'CHANGED_SINCE', message: 'Look again', details: ['PURCHASE_FAILED'] },
    }),
  );
  const askFirst = 'Ask the provider first: a purchase failed';
  await page.goto(`/orders?search=${order.orderNumber}`);
  await expect(page.getByRole('row').filter({ hasText: order.orderNumber })).toContainText(askFirst);
  await expect(page.getByRole('table')).not.toContainText('Buy again');

  await page.goto(`/orders/${order.id}`);
  // The API allows it all the same, so the dialog has to say what comes first.
  await page.getByRole('button', { name: 'Buy again' }).click();
  await expect(page.getByRole('dialog')).toContainText('Ask the provider first');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Mark as settled' }).click();
  const dialog = page.getByRole('dialog', { name: askFirst });
  await dialog.getByRole('button', { name: 'Mark as settled' }).click();
  await expect(dialog.getByRole('alert')).toContainText(askFirst);
  await expect(dialog).not.toContainText(/buy again|try again/i);
});
