import { randomUUID } from 'node:crypto';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { admin, logIn, mock, type Role, sql } from './helpers.ts';

// Each test has a destination, type or channel of its own, as they all share the seeded listings.

interface Row {
  id: string;
  title: string;
  version: number;
  status: string;
  variationCount: number;
}
interface Detail extends Row {
  destination: { id: string };
  productType: string;
  tier1Name: string;
  tier2Name: string;
  options1: string[];
  options2: string[];
  variations: { option1: string; option2: string; product: { id: string } }[];
}

/** The newest listing of the channel with exactly this title. */
async function find(page: Page, channel: string, title: string): Promise<Row> {
  const path = `/admin/listings?channel=${channel}&search=${encodeURIComponent(title)}`;
  const { items } = await admin<{ items: Row[] }>(page, path);
  const found = items.find((each) => each.title === title);
  if (!found) throw new Error(`No listing "${title}" on ${channel}`);
  return found;
}
const detail = (page: Page, id: string) => admin<Detail>(page, `/admin/listings/${id}`);

/** A draft with the products of `from`, made without the screen. Returns its id. */
async function copyOf(page: Page, from: Detail, channel: string, title: string): Promise<string> {
  const { id } = await admin<{ id: string }>(page, '/admin/listings', {
    channel,
    destination: from.destination.id,
    productType: from.productType,
    title,
    tier1Name: from.tier1Name,
    tier2Name: from.tier2Name,
    options1: from.options1,
    options2: from.options2,
    variations: from.variations.map(({ option1, option2, product }) => ({
      productId: product.id,
      option1,
      option2,
    })),
  });
  return id;
}

async function archive(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Archive' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Archive' }).click();
  await expect(status(page)).toHaveText('Archived');
}

async function asSomeoneElse(browser: Browser, role: Role, work: (page: Page) => Promise<void>) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await logIn(page, role);
  await work(page);
  await context.close();
}

const status = (page: Page) => page.getByTestId('listing-status');
const grid = (page: Page) => page.getByRole('grid', { name: 'Products of this listing' });
const cell = (page: Page, option1: string, option2: string) =>
  grid(page).getByRole('gridcell', { name: `${option1}, ${option2}:` });
const meter = (page: Page, name: string) => page.getByRole('group', { name, exact: true });
const inTheWay = (page: Page) => page.getByRole('region', { name: 'In the way of publishing' });
const publish = (page: Page) => page.getByRole('button', { name: 'Publish', exact: true });

test('a listing is archived, built anew within the limits, and published', async ({ page }) => {
  await logIn(page, 'operations');
  await page.getByRole('link', { name: 'Listings' }).click();
  await expect(page.getByRole('heading', { name: 'Listings' })).toBeVisible();
  await page.getByLabel('Channel').selectOption('SHOPEE');
  await page.getByLabel('Destination').selectOption({ label: 'Thailand' });
  await page.getByLabel('Status').selectOption('LIVE');
  await page.getByRole('link', { name: 'Thailand Daily 1GB/2GB/3GB, 1–3 Days' }).click();
  await archive(page);
  // The filters are still there.
  await page.goBack();
  await expect(page.getByLabel('Destination')).not.toHaveValue('');
  await page.getByRole('link', { name: 'Thailand Daily 1GB/2GB/3GB, 4–12 Days' }).click();
  await archive(page);

  await page.getByRole('link', { name: 'Start a new draft from this' }).click();
  await expect(page.getByRole('heading', { name: 'New listing' })).toBeVisible();
  await page.getByLabel('Title', { exact: true }).fill('Thailand Daily eSIM, made by hand');
  await expect(meter(page, 'Variations')).toContainText('24 of 50');
  await expect(meter(page, 'Price range')).toContainText('6.34× of 7×');
  await expect(publish(page)).toBeEnabled();

  // One shorter stay is too much: its cheapest product costs less than a seventh of the dearest.
  await page.getByRole('button', { name: 'Add day option' }).click();
  const days = page.getByRole('group', { name: 'Day options to add' });
  await days.getByRole('button', { name: '3 Days', exact: true }).click();
  await expect(cell(page, '1GB', '3 Days')).toHaveAttribute('aria-selected', 'true');
  await expect(meter(page, 'Variations')).toContainText('27 of 50');
  await expect(meter(page, 'Price range')).toContainText('1GB, 3 Days');
  await expect(meter(page, 'Price range')).toContainText('3GB, 12 Days');
  await expect(publish(page)).toBeDisabled();
  await expect(inTheWay(page)).toContainText('more than 7 times');

  // One whose product is in another live listing can be seen, but not chosen.
  await days.getByRole('button', { name: '15 Days', exact: true }).click();
  const taken = cell(page, '1GB', '15 Days');
  await expect(taken).toHaveAttribute('aria-disabled', 'true');
  await expect(taken).toHaveAccessibleName(/Thailand Daily 1GB\/2GB\/3GB, 15–30 Days/);
  await page.getByRole('button', { name: 'Take out 15 Days' }).click();
  await page.getByRole('button', { name: 'Take out 3 Days' }).click();

  await expect(inTheWay(page)).toHaveCount(0);
  await publish(page).click();
  await expect(status(page)).toHaveText(/Being published|Live/);
  // Without a reload: the page looks again by itself.
  await expect(status(page)).toHaveText('Live', { timeout: 40_000 });
  await expect(page.getByRole('heading', { name: 'Thailand Daily eSIM, made by hand' })).toBeVisible();
  await expect(page.getByText('In sync with Shopee')).toBeVisible();
});

test('the second of two people keeps what they typed, and is told why', async ({ page, browser }) => {
  await logIn(page, 'operations');
  const from = await detail(page, (await find(page, 'LAZADA', 'China Data Plan 1–50GB, 3–30 Days')).id);
  const id = await copyOf(page, from, 'LAZADA', 'Two people at once');
  await page.goto(`/listings/${id}`);
  const title = page.getByLabel('Title', { exact: true });
  await expect(title).toHaveValue('Two people at once');

  await asSomeoneElse(browser, 'admin', async (colleague) => {
    await colleague.goto(`/listings/${id}`);
    await colleague.getByLabel('Title', { exact: true }).fill('The first to save');
    await colleague.getByRole('button', { name: 'Save draft' }).click();
    await expect(colleague.getByText('The draft is saved.')).toBeVisible();
  });

  await title.fill('The second to save');
  await cell(page, '1GB', '3 Days').click();
  await page.getByRole('button', { name: 'Save draft' }).click();
  const alert = page.getByRole('main').getByRole('alert');
  await expect(alert).toContainText('Someone else has saved this listing');
  await expect(alert).toContainText('What you entered is still here');
  await expect(title).toHaveValue('The second to save');
  await expect(cell(page, '1GB', '3 Days')).toHaveAttribute('aria-selected', 'false');
  expect((await detail(page, id)).title).toBe('The first to save');

  await alert.getByRole('button', { name: 'Reload' }).click();
  await expect(title).toHaveValue('The first to save');
  await expect(cell(page, '1GB', '3 Days')).toHaveAttribute('aria-selected', 'true');
  await title.fill('Saved after all');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('The draft is saved.')).toBeVisible();
  expect((await detail(page, id)).title).toBe('Saved after all');
});

test('what is archived is what someone has seen', async ({ page, browser }) => {
  await logIn(page, 'operations');
  const from = await detail(page, (await find(page, 'LAZADA', 'China Data Plan 1–50GB, 3–30 Days')).id);
  const id = await copyOf(page, from, 'LAZADA', 'To be archived');
  await page.goto(`/listings/${id}`);
  await page.getByRole('button', { name: 'Archive' }).click();
  const dialog = page.getByRole('dialog');
  await asSomeoneElse(browser, 'admin', async (colleague) => {
    await colleague.goto(`/listings/${id}`);
    await colleague.getByLabel('Title', { exact: true }).fill('To be kept, perhaps');
    await colleague.getByRole('button', { name: 'Save draft' }).click();
    await expect(colleague.getByText('The draft is saved.')).toBeVisible();
  });
  await dialog.getByRole('button', { name: 'Archive' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Someone else has changed this listing');
  await dialog.getByRole('button', { name: 'Reload' }).click();
  await expect(dialog).toContainText('To be kept, perhaps');
  await dialog.getByRole('button', { name: 'Archive' }).click();
  await expect(status(page)).toHaveText('Archived');
});

test('a lost connection loses nothing that was entered', async ({ page }) => {
  await logIn(page, 'operations');
  const from = await detail(page, (await find(page, 'LAZADA', 'China Data Plan 1–50GB, 3–30 Days')).id);
  const id = await copyOf(page, from, 'LAZADA', 'On a bad line');
  await page.goto(`/listings/${id}`);
  const title = page.getByLabel('Title', { exact: true });
  await title.fill('Entered on a bad line');
  await cell(page, '1GB', '3 Days').click();
  const isSaving = (url: URL) => url.pathname === `/admin/listings/${id}`;
  await page.route(isSaving, (route) =>
    route.request().method() === 'PUT' ? route.abort() : route.continue(),
  );
  await page.getByRole('button', { name: 'Save draft' }).click();
  const alert = page.getByRole('main').getByRole('alert');
  await expect(alert).toContainText('could not be reached');
  await page.unroute(isSaving);
  await alert.getByRole('button', { name: 'Reload' }).click();
  await expect(alert).toHaveCount(0);
  await expect(title).toHaveValue('Entered on a bad line');
  await expect(cell(page, '1GB', '3 Days')).toHaveAttribute('aria-selected', 'false');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('The draft is saved.')).toBeVisible();
  const saved = await detail(page, id);
  expect([saved.title, saved.variationCount]).toEqual(['Entered on a bad line', 41]);
});

test('a new listing of the website is live at once, and can still be changed', async ({ page }) => {
  await logIn(page, 'operations');
  const title = 'Singapore Data Plan 1–50GB, 3–30 Days';
  const old = await find(page, 'WEBSITE', title);
  await admin(page, `/admin/listings/${old.id}/archive`, { version: old.version });
  await page.goto('/listings/new');
  await page.getByLabel('Channel').selectOption('WEBSITE');
  await page.getByLabel('Destination').selectOption({ label: 'Singapore' });
  await page.getByLabel('Type').selectOption({ label: 'Data plan' });
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(inTheWay(page)).toContainText('It has no products yet');
  await page.getByLabel('Title', { exact: true }).fill('Singapore, by hand');
  await page.getByRole('button', { name: 'Add data option' }).click();
  await page.getByRole('button', { name: 'Add all 7' }).click();
  await page.getByRole('button', { name: 'Add day option' }).click();
  await page.getByRole('button', { name: 'Add all 6' }).click();
  await expect(meter(page, 'Variations')).toContainText('42, without a limit');
  await publish(page).click();
  await expect(page.getByText('Published. It is live on the website.')).toBeVisible();
  await expect(status(page)).toHaveText('Live');
  await cell(page, '50GB', '30 Days').click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Saved. Buyers see the change now.')).toBeVisible();
  expect((await find(page, 'WEBSITE', 'Singapore, by hand')).variationCount).toBe(41);
});

test('a publish that the server refuses says why, and can be repaired', async ({ page, browser }) => {
  await logIn(page, 'admin');
  const old = await find(page, 'SHOPEE', 'Singapore Unlimited Data, 1–7 Days');
  const from = await detail(page, old.id);
  await admin(page, `/admin/listings/${old.id}/archive`, { version: old.version });
  const mine = await copyOf(page, from, 'SHOPEE', 'Mine');
  const [first] = from.variations;
  const theirs = await copyOf(
    page,
    { ...from, options2: [first!.option2], variations: [first!] },
    'SHOPEE',
    'Theirs',
  );
  await page.goto(`/listings/${mine}`);
  await expect(publish(page)).toBeEnabled();

  // Someone else is faster with one of the products.
  await asSomeoneElse(browser, 'operations', async (colleague) => {
    await colleague.goto(`/listings/${theirs}`);
    await publish(colleague).click();
    await expect(status(colleague)).toHaveText(/Being published|Live/);
  });

  await publish(page).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Theirs');
  await expect(status(page)).toHaveText('Draft');
  await expect(inTheWay(page)).toContainText('Theirs');
  await expect(publish(page)).toBeDisabled();
  await cell(page, first!.option1, first!.option2).click();
  await expect(inTheWay(page)).toHaveCount(0);
  await publish(page).click();
  await expect(status(page)).toHaveText('Live', { timeout: 40_000 });
  expect((await detail(page, mine)).variationCount).toBe(from.variations.length - 1);
});

test('a live listing of the website can be edited while it sells', async ({ page }) => {
  await logIn(page, 'operations');
  const { id } = await find(page, 'WEBSITE', 'Vietnam Data Plan 1–50GB, 3–30 Days');
  await page.goto(`/listings/${id}`);
  await expect(status(page)).toHaveText('Live');
  const save = page.getByRole('button', { name: 'Save changes' });
  await expect(save).toBeDisabled();
  await expect(publish(page)).toHaveCount(0);

  await page.getByLabel('Title', { exact: true }).fill('Vietnam Data Plan, changed');
  await page.getByRole('button', { name: 'Take out 50GB' }).click();
  await cell(page, '1GB', '3 Days').click();
  await expect(meter(page, 'Variations')).toContainText('35, without a limit');
  await save.click();
  await expect(page.getByText('Saved. Buyers see the change now.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Vietnam Data Plan, changed' })).toBeVisible();
  const saved = await detail(page, id);
  expect([saved.status, saved.variationCount]).toEqual(['LIVE', 35]);
  expect(saved.options1).toEqual(['1GB', '3GB', '5GB', '10GB', '20GB', '30GB']);
});

test('on Shopee only the title of a live listing changes, and a new draft starts from it', async ({
  page,
}) => {
  await logIn(page, 'operations');
  const { id } = await find(page, 'SHOPEE', 'Singapore Data Plan 10–50GB, 3–30 Days');
  await page.goto(`/listings/${id}`);
  await expect(page.getByText('Only the title can change')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add day option' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Take out/ })).toHaveCount(0);
  await page.getByLabel('Title', { exact: true }).fill('Singapore Data Plan, big ones');
  await page.getByRole('button', { name: 'Save title' }).click();
  await expect(page.getByRole('heading', { name: 'Singapore Data Plan, big ones' })).toBeVisible();
  await expect(page.getByText('In sync with Shopee')).toBeVisible({ timeout: 30_000 });

  await page.getByRole('link', { name: 'Start a new draft from this' }).click();
  await expect(page.getByRole('heading', { name: 'New listing' })).toBeVisible();
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Singapore Data Plan, big ones');
  await expect(meter(page, 'Variations')).toContainText('24 of 50');
  // The old one still sells them all.
  await expect(inTheWay(page)).toContainText('Singapore Data Plan, big ones');
  await expect(publish(page)).toBeDisabled();
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(status(page)).toHaveText('Draft');
  await expect(page.getByText('Saved as a draft.')).toBeVisible();
});

test('an archived listing that may still sell stands out until Shopee took it off sale', async ({
  page,
}) => {
  await logIn(page, 'operations');
  const title = 'Vietnam Data Plan 1–5GB, 3–30 Days';
  const { id } = await find(page, 'SHOPEE', title);
  await mock('_scenario', { target: 'shopee.products', behaviour: 'fail', count: 50 });
  await page.goto(`/listings/${id}`);
  await archive(page);
  await expect(page.getByText('May still be on sale at Shopee')).toBeVisible();
  // It says what the last try met, and keeps trying.
  await expect(page.getByText(/HTTP 500/)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Tell Shopee again' })).toHaveCount(0);

  // A day later it gives up.
  await sql(`UPDATE "Listing" SET "marketplaceFailingSince" = now() - interval '25 hours',
    "pushLeasedUntil" = NULL WHERE id = '${id}'`);
  await sql(`INSERT INTO "OutboxEvent" (type, "entityId")
    VALUES ('listing.publish_requested', '${id}')`);
  const again = page.getByRole('button', { name: 'Tell Shopee again' });
  await expect(again).toBeVisible({ timeout: 40_000 });
  await expect(page.getByText(/Given up after 24 hours/)).toBeVisible();

  await page.goto('/listings?channel=SHOPEE&status=ARCHIVED');
  const row = page.getByRole('row').filter({ hasText: title });
  await expect(row).toContainText('May still be on sale at Shopee');
  await expect(row).toContainText('Given up after 24 hours');

  await mock('_scenario/clear', {});
  // Nothing is sent for a minute after a call without an answer.
  await sql(`UPDATE "Listing" SET "pushLeasedUntil" = NULL WHERE id = '${id}'`);
  await row.getByRole('link', { name: title }).click();
  await again.click();
  await expect(page.getByText('Off sale at Shopee')).toBeVisible({ timeout: 40_000 });
  await expect(page.getByRole('button', { name: 'Tell Shopee again' })).toHaveCount(0);
});

test('Finance sees listings, and changes nothing', async ({ page }) => {
  await logIn(page, 'finance');
  await page.getByRole('link', { name: 'Listings' }).click();
  await expect(page.getByRole('row').nth(1)).toBeVisible();
  await expect(page.getByRole('link', { name: 'New listing' })).toHaveCount(0);
  const { id } = await find(page, 'WEBSITE', 'China Daily eSIM, 1–30 Days');
  await page.goto(`/listings/${id}`);
  await expect(status(page)).toHaveText('Live');
  await expect(page.getByRole('table', { name: 'Products of this listing' })).toContainText('17.28');
  await expect(page.getByRole('main').getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('textbox')).toHaveCount(0);
  await page.goto('/listings/new');
  await expect(page.getByText('Only Operations and admins make listings.')).toBeVisible();
});

test('leaving with unsaved changes asks first', async ({ page }) => {
  await logIn(page, 'operations');
  const from = await detail(page, (await find(page, 'LAZADA', 'China Data Plan 1–50GB, 3–30 Days')).id);
  const id = await copyOf(page, from, 'LAZADA', `Draft ${randomUUID().slice(0, 8)}`);
  await page.getByRole('link', { name: 'Listings' }).click();
  await page.getByRole('link', { name: (await detail(page, id)).title }).click();
  const title = page.getByLabel('Title', { exact: true });
  await title.fill('Not saved');
  const dialog = page.getByRole('dialog', { name: 'Leave without saving?' });

  await page.getByRole('link', { name: 'Orders' }).click();
  await dialog.getByRole('button', { name: 'Stay' }).click();
  await expect(title).toHaveValue('Not saved');
  await page.goBack();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(title).toHaveValue('Not saved');
  // The browser asks when the tab itself is left.
  const asked = page.waitForEvent('dialog');
  // It never ends, as the reload is refused below.
  page.reload().catch(() => {});
  const question = await asked;
  expect(question.type()).toBe('beforeunload');
  await question.dismiss();
  await expect(title).toHaveValue('Not saved');

  await page.goBack();
  await dialog.getByRole('button', { name: 'Leave' }).click();
  await expect(page).toHaveURL(/\/listings$/);
  // Nothing to ask once everything is as it was.
  await page.goto(`/listings/${id}`);
  const before = await title.inputValue();
  await title.fill('Changed');
  await title.fill(before);
  await page.getByRole('link', { name: 'Orders' }).click();
  await expect(page).toHaveURL(/\/orders$/);
});

test('the largest listing is used with the keyboard, on a phone-sized screen too', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await logIn(page, 'operations');
  const { id } = await find(page, 'WEBSITE', 'Hong Kong & Macau Daily eSIM, 1–30 Days');
  await page.goto(`/listings/${id}`);
  await expect(meter(page, 'Variations')).toContainText('120, without a limit');
  // One stop for the Tab key, whatever the size.
  await expect(grid(page).locator('[tabindex="0"]')).toHaveCount(1);
  await cell(page, '1GB', '1 Day').focus();
  await page.keyboard.press('End');
  await expect(cell(page, '1GB', '30 Days')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Space');
  await expect(cell(page, '2GB', '30 Days')).toHaveAttribute('aria-selected', 'false');
  await expect(meter(page, 'Variations')).toContainText('119, without a limit');
  // The names of the rows stay in sight, and the page itself is not wider than the screen.
  await expect(grid(page).getByRole('rowheader', { name: /^2GB/ })).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  // The whole row, from its name.
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowLeft');
  await expect(grid(page).getByRole('rowheader', { name: /^2GB/ })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(meter(page, 'Variations')).toContainText('120, without a limit');
  await page.keyboard.press('Delete');
  await expect(meter(page, 'Variations')).toContainText('90, without a limit');
  await expect(grid(page).getByRole('rowheader')).toHaveCount(3);
});
