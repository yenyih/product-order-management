import { expect, type Page, test } from '@playwright/test';
import { admin, logIn as logInFirst, mock, placeOrder, requestRefund, type Role } from './helpers.ts';

/** Most of these are about the orders, whose list has every kind of filter. */
async function logIn(page: Page, role: Role): Promise<void> {
  await logInFirst(page, role);
  await page.goto('/orders');
}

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
  await expect(reason).toHaveAccessibleDescription(/^Fill this in/);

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
  await expect(amounts.nth(1)).toHaveAccessibleDescription(/^Enter an amount such as 17\.28/);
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

/** Holds back the app's navigations until the returned function is called, as on a slow line. */
async function holdNavigations(page: Page, path = '/orders'): Promise<() => Promise<void>> {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const isNavigation = ({ pathname }: URL) => pathname === path;
  await page.route(isNavigation, async (route) => {
    if (route.request().headers()['rsc']) await released;
    // One that was overtaken by a later one is gone.
    await route.continue().catch(() => {});
  });
  return async () => {
    release();
    await page.unroute(isNavigation);
  };
}

const chosen = async (page: Page) => ({
  channel: await page.getByLabel('Channel').inputValue(),
  status: await page.getByLabel('Status').inputValue(),
  from: await page.getByLabel('From', { exact: true }).inputValue(),
});
const inAddress = (page: Page) => Object.fromEntries(new URL(page.url()).searchParams);

test('filters changed before the address has caught up are all kept', async ({ page }) => {
  await logIn(page, 'admin');
  const from = page.getByLabel('From', { exact: true });
  const status = page.getByLabel('Status');

  let release = await holdNavigations(page);
  await from.focus();
  await page.keyboard.type('12242026');
  await page.keyboard.press('Enter');
  await status.selectOption('DELIVERED');
  await release();
  await expect.poll(() => inAddress(page)).toEqual({ from: '2026-12-24', status: 'DELIVERED' });
  expect(await chosen(page)).toEqual({ channel: '', status: 'DELIVERED', from: '2026-12-24' });

  await page.goto('/orders');
  release = await holdNavigations(page);
  await page.getByLabel('Channel').selectOption('SHOPEE');
  await status.selectOption('PROCESSING');
  await release();
  await expect.poll(() => inAddress(page)).toEqual({ channel: 'SHOPEE', status: 'PROCESSING' });
  expect(await chosen(page)).toEqual({ channel: 'SHOPEE', status: 'PROCESSING', from: '' });
});

test('a tab pressed before the address has caught up is kept', async ({ page }) => {
  await logIn(page, 'admin');
  await page.goto('/refunds');
  const all = page.getByRole('navigation', { name: 'Which refunds' }).getByRole('link', {
    name: 'All',
  });
  // Still a link, for the keyboard and for opening it elsewhere.
  await expect(all).toHaveAttribute('href', '/refunds?view=all');
  const status = page.getByLabel('Status');
  const release = await holdNavigations(page, '/refunds');
  await all.press('Enter');
  await status.selectOption('CLOSED');
  await release();
  await expect.poll(() => inAddress(page)).toEqual({ view: 'all', status: 'CLOSED' });
  await expect(status).toHaveValue('CLOSED');
  await expect(all).toHaveAttribute('aria-current', 'page');
});

test('a filter changed while another page loads is kept, and so is the page', async ({ page }) => {
  await logIn(page, 'admin');
  // A list that always goes on, without 50 orders.
  const cursors: (string | null)[] = [];
  await page.route(/\/admin\/orders(\?|$)/, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    cursors.push(query.get('cursor'));
    query.delete('cursor');
    const response = await route.fetch({
      url: `${new URL(route.request().url()).origin}/admin/orders?${query}`,
    });
    const answer = (await response.json()) as object;
    await route.fulfill({ response, json: { ...answer, nextCursor: 'on' } });
  });
  await page.goto('/orders');
  const next = page.getByRole('link', { name: 'Next page' });
  // Still a link, for opening it elsewhere.
  await expect(next).toHaveAttribute('href', '/orders?cursor=on');
  let release = await holdNavigations(page);
  await next.press('Enter');
  // The list goes on before the address does.
  await expect.poll(() => cursors).toContain('on');
  await release();
  await expect.poll(() => inAddress(page)).toEqual({ cursor: 'on' });

  await page.goto('/orders');
  release = await holdNavigations(page);
  await next.click();
  await page.getByLabel('Channel').selectOption('SHOPEE');
  await next.click();
  await page.getByLabel('Status').selectOption('PROCESSING');
  await release();
  // A cursor fits only the filters that it came with.
  await expect.poll(() => inAddress(page)).toEqual({ channel: 'SHOPEE', status: 'PROCESSING' });
  await next.click();
  await expect
    .poll(() => inAddress(page))
    .toEqual({ channel: 'SHOPEE', status: 'PROCESSING', cursor: 'on' });
});

test('"back" wins over a change that has not arrived', async ({ page }) => {
  await logIn(page, 'admin');
  await page.getByLabel('Channel').selectOption('SHOPEE');
  await expect(page).toHaveURL(/channel=SHOPEE$/);
  const release = await holdNavigations(page);
  await page.getByLabel('Status').selectOption('DELIVERED');
  await page.goBack();
  await release();
  await expect(page).toHaveURL(/\/orders$/);
  await expect.poll(() => chosen(page)).toEqual({ channel: '', status: '', from: '' });
  // And the next change starts from there.
  await page.getByLabel('Status').selectOption('CANCELLED');
  await expect.poll(() => inAddress(page)).toEqual({ status: 'CANCELLED' });
});

test('"Clear filters" empties what was only typed too, and keeps the focus', async ({ page }) => {
  await logIn(page, 'admin');
  const search = page.getByLabel('Full order number or email');
  const from = page.getByLabel('From', { exact: true });
  const to = page.getByLabel('To', { exact: true });
  await page.getByLabel('Status').selectOption('DELIVERED');
  await search.fill('typed, not searched');
  await from.focus();
  await page.keyboard.type('12');
  await to.focus();
  await page.keyboard.type('12311999');
  await expect(from).toHaveAccessibleDescription(/whole date/);

  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page).toHaveURL(/\/orders$/);
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  for (const date of [from, to]) {
    // One after the other, on one page.
    // eslint-disable-next-line no-await-in-loop
    await expect(date).toHaveValue('');
    // eslint-disable-next-line no-await-in-loop
    await expect(date).not.toHaveAttribute('aria-invalid', 'true');
    // Nothing half typed is left in it.
    // eslint-disable-next-line no-await-in-loop
    expect(await date.evaluate((input: HTMLInputElement) => input.validity.badInput)).toBe(false);
  }
});

const statusMessage = (page: Page) => page.locator('[role="status"][tabindex="-1"]');

test('a browser that does not focus buttons still gets the focus somewhere', async ({ page }) => {
  const order = await placeOrder();
  const refundId = await requestRefund(order, order.unitIds);
  await logIn(page, 'admin');
  await page.goto(`/refunds/${refundId}`);
  // As Safari clicks: the button does not get the focus, and the page's body has it.
  await page.getByRole('button', { name: 'Reject', exact: true }).evaluate((button) => {
    (document.activeElement as HTMLElement).blur();
    (button as HTMLButtonElement).click();
  });
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(statusMessage(page)).toBeFocused();
});

test('a form that goes away after success leaves the focus at what was done', async ({ page }) => {
  const order = await placeOrder();
  const refundId = await requestRefund(order, order.unitIds);
  await logIn(page, 'admin');
  await page.goto(`/refunds/${refundId}`);
  const amount = page.getByLabel('Refund to the buyer (MYR)');
  await amount.fill('1');
  await amount.press('Enter');
  await expect(statusMessage(page)).toContainText('Approved.');
  await expect(statusMessage(page)).toBeFocused();

  const reference = page.getByLabel('Payment reference');
  await reference.fill('BANK-0003');
  await reference.press('Enter');
  await expect(statusMessage(page)).toContainText('Saved');
  await expect(statusMessage(page)).toBeFocused();
});

test('a form that stayed after success does not take the focus later', async ({ page }) => {
  const order = await placeOrder();
  const refundId = await requestRefund(order, order.unitIds);
  await logIn(page, 'admin');
  await page.goto(`/refunds/${refundId}`);
  const check = page.getByRole('button', { name: 'Check the use now' });
  await check.press('Enter');
  await expect(statusMessage(page)).toContainText('The provider was asked.');
  await expect(check).toBeEnabled();
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());

  // A colleague rejects it, and the page reads that when someone comes back to the tab.
  await admin(page, `/admin/refunds/${refundId}/reject`, { reason: 'Decided by a colleague' });
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(check).toHaveCount(0, { timeout: 1_000 });
  }).toPass();
  await expect(page.getByTestId('refund-status')).toHaveText('Rejected');
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
});
