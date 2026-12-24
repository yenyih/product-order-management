import { expect, type Page, test } from '@playwright/test';
import { logIn, mock, placeOrder, requestRefund } from './helpers.ts';

// What every list, dialog and form has in common: filters, focus and what went wrong.

/** The query of each time the page asked for a list of orders. */
function ordersAskedFor(page: Page): URLSearchParams[] {
  const asked: URLSearchParams[] = [];
  page.on('request', (request) => {
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === '/admin/orders') asked.push(searchParams);
  });
  return asked;
}

test('a date can be typed, is applied once it is whole, and follows "back"', async ({ page }) => {
  await logIn(page, 'admin');
  const asked = ordersAskedFor(page);
  const from = page.getByLabel('From', { exact: true });
  const to = page.getByLabel('To', { exact: true });

  await from.focus();
  await page.keyboard.type('12242026');
  await expect(from).toHaveValue('2026-12-24');
  // Not before it is left, or Enter is pressed.
  expect(new URL(page.url()).search).toBe('');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/orders\?from=2026-12-24$/);
  await expect(from).toBeFocused();

  await to.focus();
  await page.keyboard.type('12312026');
  await expect(to).toHaveValue('2026-12-31');
  await page.getByRole('heading', { name: 'Orders' }).click();
  await expect(page).toHaveURL(/from=2026-12-24&to=2026-12-31$/);
  await expect
    .poll(() => asked.map((query) => query.get('to')))
    .toContain('2027-01-01T00:00:00+08:00');

  await page.goBack();
  await expect(page).toHaveURL(/\/orders\?from=2026-12-24$/);
  await expect(to).toHaveValue('');
  await expect(from).toHaveValue('2026-12-24');
  await page.goForward();
  await expect(to).toHaveValue('2026-12-31');

  // Cleared with a button, and with one key.
  await page.getByRole('button', { name: 'Clear To' }).click();
  await expect(page).toHaveURL(/\/orders\?from=2026-12-24$/);
  await expect(to).toHaveValue('');
  await expect(to).toBeFocused();
  await from.focus();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/orders$/);
  await expect(from).toHaveValue('');

  // A whole date picked with the mouse is one change without a key, and applies at once.
  await from.fill('2026-11-05');
  await expect(page).toHaveURL(/\/orders\?from=2026-11-05$/);

  for (const query of asked) {
    for (const name of ['from', 'to']) expect(query.get(name) ?? '20').toMatch(/^20/);
  }
});

test('a year before 2000 or after 2099 is refused at the field', async ({ page }) => {
  await logIn(page, 'admin');
  const asked = ordersAskedFor(page);
  const from = page.getByLabel('From', { exact: true });
  await from.focus();
  await page.keyboard.type('12241999');
  await page.keyboard.press('Enter');
  await expect(from).toHaveAccessibleDescription('Use a year from 2000 to 2099.');
  await expect(from).toHaveAttribute('aria-invalid', 'true');
  expect(new URL(page.url()).search).toBe('');
  expect(asked.filter((query) => query.has('from'))).toEqual([]);

  // Nor when it comes with the address.
  await page.goto('/orders?from=1999-01-01');
  await expect(from).toHaveAccessibleDescription('Use a year from 2000 to 2099.');
  await expect.poll(() => asked.length).toBeGreaterThan(0);
  expect(asked.filter((query) => query.has('from'))).toEqual([]);
});

test('the search keeps the focus, and says what is wrong with it', async ({ page }) => {
  const order = await placeOrder();
  await logIn(page, 'admin');
  const search = page.getByLabel('Full order number or email');
  await search.fill(order.orderNumber);
  await search.press('Enter');
  await expect(page).toHaveURL(new RegExp(`search=${order.orderNumber}`));
  await expect(page.getByRole('cell', { name: order.orderNumber })).toBeVisible();
  await expect(search).toBeFocused();
  await page.goBack();
  await expect(search).toHaveValue('');

  await search.fill('not@an');
  await search.press('Enter');
  await expect(search).toHaveAttribute('aria-invalid', 'true');
  await expect(search).toHaveAccessibleDescription(/email/i);
});

test('the tabs of the refunds are not filters', async ({ page }) => {
  await logIn(page, 'admin');
  await page.goto('/refunds?view=all');
  await expect(page.getByRole('heading', { name: 'Refunds' })).toBeVisible();
  await expect(page.getByLabel('Status')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Clear filters' })).toHaveCount(0);

  await page.getByLabel('Status').selectOption('CLOSED');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page).toHaveURL(/\/refunds\?view=all$/);
});

test('the focus goes back to where a dialog was opened from', async ({ page }) => {
  const order = await placeOrder();
  const refundId = await requestRefund(order, order.unitIds);
  await logIn(page, 'admin');
  await page.goto(`/refunds/${refundId}`);
  const reject = page.getByRole('button', { name: 'Reject', exact: true });
  const dialog = page.getByRole('dialog');

  await reject.press('Enter');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(reject).toBeFocused();

  await reject.press('Enter');
  await dialog.getByRole('button', { name: 'Cancel' }).press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(reject).toBeFocused();

  // Spaces only: the API refuses them, and says so at the field.
  await reject.press('Enter');
  const reason = dialog.getByLabel('Reason');
  await reason.fill('   ');
  await reason.press('Enter');
  await expect(reason).toHaveAttribute('aria-invalid', 'true');
  await expect(reason).toHaveAccessibleDescription(/Too small|>=1|characters/);

  // After success the button is gone, so the focus goes to what says what was done.
  await reason.fill('The buyer changed their mind');
  await reason.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'Rejected.' })).toBeFocused();

  // Where the button stays, it gets the focus back after success too.
  await page.goto(`/orders/${order.id}`);
  const correct = page.getByRole('button', { name: 'Correct the email' });
  await correct.press('Enter');
  await dialog.getByLabel('Email').fill(`new-${order.email}`);
  await dialog.getByLabel('Email').press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(correct).toBeFocused();
});

test('a refused amount is shown at the line it belongs to', async ({ page }) => {
  const order = await placeOrder({ quantity: 2 });
  const refundId = await requestRefund(order, order.unitIds);
  await logIn(page, 'admin');
  await page.goto(`/refunds/${refundId}`);
  const amounts = page.getByLabel('Refund to the buyer (MYR)');
  await amounts.nth(0).fill('1');
  await amounts.nth(1).fill('2');
  // The screen's own check would stop this, so it is changed on the way to the API.
  await page.route('**/admin/refunds/*/approve', (route) => {
    const body = route.request().postDataJSON() as { lines: { buyerRefundMyr: string }[] };
    body.lines[1]!.buyerRefundMyr = 'abc';
    return route.continue({ postData: body });
  });
  await page.getByRole('button', { name: 'Approve refund' }).click();
  await expect(amounts.nth(1)).toHaveAccessibleDescription(/at most 2 decimals/);
  await expect(amounts.nth(1)).toHaveAttribute('aria-invalid', 'true');
  await expect(amounts.nth(0)).not.toHaveAttribute('aria-invalid', 'true');
  const alert = page.getByRole('main').getByRole('alert');
  await expect(alert).toContainText('Check what you entered.');
  await expect(alert.getByRole('listitem')).toHaveCount(0);

  // What belongs to no field is listed above the button.
  await page.unroute('**/admin/refunds/*/approve');
  await page.route('**/admin/refunds/*/approve', (route) =>
    route.continue({ postData: { ...route.request().postDataJSON(), usageUnknown: 'no' } }),
  );
  await page.getByRole('button', { name: 'Approve refund' }).click();
  await expect(alert.getByRole('listitem')).toHaveText(/boolean/);
});

test('a reload that fails keeps the error and the input', async ({ page, browser }) => {
  const order = await placeOrder();
  const refundId = await requestRefund(order, order.unitIds);
  await logIn(page, 'admin');
  await page.goto(`/refunds/${refundId}`);
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Reason').fill('Mine');

  const other = await browser.newContext();
  const colleague = await other.newPage();
  await logIn(colleague, 'admin');
  await colleague.goto(`/refunds/${refundId}`);
  await colleague.getByRole('button', { name: 'Reject', exact: true }).click();
  await colleague.getByLabel('Reason').fill('Theirs');
  await colleague.getByRole('button', { name: 'Reject refund' }).click();
  await expect(colleague.getByTestId('refund-status')).toHaveText('Rejected');
  await other.close();

  await dialog.getByRole('button', { name: 'Reject refund' }).click();
  const alert = dialog.getByRole('alert');
  await expect(alert).toContainText('This refund is decided already.');
  const refundPath = `**/admin/refunds/${refundId}`;
  await page.route(refundPath, (route) => route.abort());
  await alert.getByRole('button', { name: 'Reload' }).click();
  await expect(alert).toContainText('Reloading did not work');
  await expect(alert).toContainText('This refund is decided already.');
  await expect(dialog.getByLabel('Reason')).toHaveValue('Mine');

  await page.unroute(refundPath);
  await alert.getByRole('button', { name: 'Reload' }).click();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(page.getByTestId('refund-status')).toHaveText('Rejected');
});

test('a failed purchase says why, and not that it cost anything', async ({ page }) => {
  await mock('_scenario', { target: 'create', behaviour: 'issue_fail:5044' });
  const order = await placeOrder({ status: 'NEEDS_ATTENTION' });
  await logIn(page, 'admin');
  await page.goto(`/orders/${order.id}`);
  // The purchase's own item, which is inside the eSIM's.
  const purchase = page.getByRole('listitem').filter({ hasText: 'Purchase 1' }).last();
  await expect(purchase).toContainText('the provider has no eSIM card available');
  await expect(purchase).not.toContainText('5044');
  await expect(purchase).not.toContainText('costs');
});
