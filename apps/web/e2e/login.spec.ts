import { expect, test } from '@playwright/test';
import { logIn, loginOf, placeOrder } from './helpers.ts';

test('someone without a session logs in, and is back where they were', async ({ page }) => {
  const order = await placeOrder();
  await page.goto(`/orders?search=${order.orderNumber}`);
  await expect(page).toHaveURL(/\/login\?next=/);

  await page.getByLabel('Email').fill(loginOf('operations').email);
  await page.getByLabel('Password').fill('a wrong password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toHaveText('Wrong email or password.');

  // What was entered is still there.
  await expect(page.getByLabel('Email')).toHaveValue(loginOf('operations').email);
  await page.getByLabel('Password').fill(loginOf('operations').password);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page).toHaveURL(new RegExp(`/orders\\?search=${order.orderNumber}$`));
  await expect(page.getByRole('link', { name: order.orderNumber })).toBeVisible();
  // The cookie is for the server only.
  expect(await page.evaluate(() => document.cookie)).toBe('');

  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto('/refunds');
  await expect(page).toHaveURL(/\/login\?next=%2Frefunds$/);
});

for (const next of ['//evil.example/orders', '/\\evil.example', 'https://evil.example']) {
  test(`the login does not lead away to ${next}`, async ({ page }) => {
    const left: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('evil')) left.push(new URL(request.url()).host);
    });
    await page.goto(`/login?next=${encodeURIComponent(next)}`);
    await page.getByLabel('Email').fill(loginOf('finance').email);
    await page.getByLabel('Password').fill(loginOf('finance').password);
    await page.getByRole('button', { name: 'Log in' }).click();
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    expect(new URL(page.url()).origin).toBe(process.env.E2E_WEB_URL);
    expect(left.filter((host) => host.includes('evil'))).toEqual([]);
  });
}

test('too many failed logins say when to try again', async ({ page }) => {
  await page.goto('/login');
  await page.route('**/admin/auth/login', (route) =>
    route.fulfill({
      status: 429,
      json: {
        code: 'TOO_MANY_ATTEMPTS',
        message: 'Too many failed logins. Try again in 15 minutes',
      },
    }),
  );
  await page.getByLabel('Email').fill('someone@example.com');
  await page.getByLabel('Password').fill('a wrong password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toHaveText(
    'Too many failed logins. Try again in 15 minutes.',
  );
});

test('the menu shows who is logged in', async ({ page }) => {
  await logIn(page, 'admin');
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link')).toHaveText([
    'Dashboard',
    'Orders',
    'Refunds',
    'Failed imports',
    'Listings',
    'Prices',
    'Catalogue',
    'Reports',
    'Settings',
    'Users',
    'Audit log',
  ]);
});
