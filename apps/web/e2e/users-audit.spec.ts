import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { logIn, sql } from './helpers.ts';

const said = (page: Page, text: string) =>
  expect(page.getByRole('status').filter({ hasText: text })).toBeVisible();
const dialog = (page: Page) => page.getByRole('dialog');

async function logInAs(page: Page, email: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Log in' }).click();
}

test('a user is added, changed, and logged out at once when disabled; the audit log has it all', async ({
  page,
  browser,
}) => {
  const id = randomUUID().slice(0, 8);
  const name = `Aisyah ${id}`;
  const email = `${id}@example.com`;
  await logIn(page, 'admin');
  await page.getByRole('link', { name: 'Users', exact: true }).click();
  await page.getByRole('button', { name: 'New user' }).click();
  await dialog(page).getByLabel('Name').fill(name);
  await dialog(page).getByLabel('Email').fill('admin@example.com');
  await dialog(page).getByLabel('Role').selectOption({ label: 'Operations' });
  await dialog(page).getByLabel('Password').fill('a first password');
  await dialog(page).getByRole('button', { name: 'Add user' }).click();
  // What was entered is still there.
  await expect(dialog(page).getByRole('alert')).toContainText('already a user with this email');
  await expect(dialog(page).getByLabel('Name')).toHaveValue(name);
  await dialog(page).getByLabel('Email').fill(email);
  await dialog(page).getByRole('button', { name: 'Add user' }).click();
  await said(page, `${name} can log in now.`);

  const context = await browser.newContext();
  const theirs = await context.newPage();
  await logInAs(theirs, email, 'a first password');
  await expect(theirs.getByRole('link', { name: 'Orders', exact: true })).toBeVisible();
  await expect(theirs.getByRole('link', { name: 'Users', exact: true })).toHaveCount(0);

  const row = page.getByRole('row').filter({ hasText: email });
  await row.getByRole('button', { name: `Disable ${name}` }).click();
  await dialog(page).getByRole('button', { name: 'Disable' }).click();
  await said(page, `${name} can no longer log in.`);
  await expect(row).toContainText('Disabled');
  // Whatever they do next leads to the login, which does not let them in.
  await theirs.getByRole('link', { name: 'Listings', exact: true }).click();
  await expect(theirs).toHaveURL(/\/login\?next=%2Flistings$/);
  await logInAs(theirs, email, 'a first password');
  await expect(theirs.getByRole('main').getByRole('alert')).toBeVisible();

  await row.getByRole('button', { name: `Enable ${name}` }).click();
  await dialog(page).getByRole('button', { name: 'Enable' }).click();
  await said(page, `${name} can log in again.`);
  await row.getByRole('button', { name: `Change the role of ${name}` }).click();
  await dialog(page).getByLabel('Role').selectOption({ label: 'Finance' });
  await dialog(page).getByRole('button', { name: 'Change role' }).click();
  await said(page, `${name} has the role Finance now.`);
  await row.getByRole('button', { name: `Set a password for ${name}` }).click();
  await dialog(page).getByLabel('Password').fill('a second password');
  await dialog(page).getByRole('button', { name: 'Set password' }).click();
  await said(page, `${name} has a new password.`);
  await logInAs(theirs, email, 'a second password');
  await expect(theirs.getByRole('button', { name: 'Log out' })).toBeVisible();
  await context.close();

  await row.getByRole('link', { name: 'Changes to this user' }).click();
  await expect(page.getByRole('heading', { name: 'Audit log' })).toBeVisible();
  await expect(page.getByText(`Only what was done to one user: ${name}.`)).toBeVisible();
  const entries = page.getByRole('row');
  await expect(entries).toHaveCount(6);
  await expect(entries.nth(1)).toContainText('Set a new password for a user');
  await expect(entries.nth(2)).toContainText('Role: Operations → Finance');
  await expect(entries.nth(4)).toContainText('Disabled a user');
  await expect(entries.nth(4)).toContainText('Can log in: Yes → No');
  await expect(entries.nth(4)).toContainText('Admin');
  await expect(entries.nth(5)).toContainText('Added a user');
});

test('the last admin can’t be locked out, and the screen says why', async ({ page }) => {
  await logIn(page, 'admin');
  await page.goto('/users');
  await page.getByRole('button', { name: 'Disable Admin' }).click();
  await expect(dialog(page)).toContainText('This is your own account');
  await dialog(page).getByRole('button', { name: 'Disable' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('This is the last active admin');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('row').filter({ hasText: 'admin@example.com' })).toContainText('Active');
});

test('the audit log is filtered, and names the system', async ({ page }) => {
  await sql(`INSERT INTO "AuditLog" (action, entity, "entityId", after)
    SELECT 'listing.refused', 'Listing', id, '{"reason": "The title is too long"}' FROM "Listing" LIMIT 1`);
  await logIn(page, 'admin');
  await page.getByRole('link', { name: 'Audit log', exact: true }).click();
  await page.getByLabel('About').selectOption({ label: 'Listing' });
  const row = page.getByRole('row').filter({ hasText: 'The title is too long' });
  await expect(row).toContainText('System');
  await expect(row).toContainText('The marketplace refused a listing');
  await expect(row.getByRole('link')).toHaveAttribute('href', /^\/listings\//);
  await page.getByLabel('Who').selectOption({ label: 'Admin' });
  await expect(row).toHaveCount(0);
  await expect(page.getByText('What the system did can’t be picked here.')).toBeVisible();
  await expect(page.getByText('Only the 100 newest users')).toHaveCount(0);
});

test('the filter “Who” says when it does not have every user', async ({ page }) => {
  await logIn(page, 'admin');
  await page.route('**/admin/users?*', async (route) => {
    const response = await route.fetch();
    const users = (await response.json()) as object;
    await route.fulfill({ response, json: { ...users, nextCursor: 'more' } });
  });
  await page.goto('/audit');
  await expect(page.getByLabel('Who')).toHaveAccessibleDescription(/Only the 100 newest users/);
});

for (const role of ['operations', 'finance'] as const) {
  for (const path of ['/settings', '/users', '/audit']) {
    test(`${role} can’t open ${path}`, async ({ page }) => {
      await logIn(page, role);
      await expect(page.getByRole('link', { name: /Settings|Users|Audit log/ })).toHaveCount(0);
      await page.goto(path);
      await expect(page.getByText(/^Only admins see/)).toBeVisible();
      await expect(page.getByRole('main').getByRole('button')).toHaveCount(0);
    });
  }
}
