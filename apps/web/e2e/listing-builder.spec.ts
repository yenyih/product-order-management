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
  await page.getByRole('link', { name: 'Listings', exact: true }).click();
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
  await page.getByRole('link', { name: 'Listings', exact: true }).click();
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
  await page.getByRole('link', { name: 'Listings', exact: true }).click();
  await page.getByRole('link', { name: (await detail(page, id)).title }).click();
  const title = page.getByLabel('Title', { exact: true });
  await title.fill('Not saved');
  const dialog = page.getByRole('dialog', { name: 'Leave without saving?' });

  await page.getByRole('link', { name: 'Orders', exact: true }).click();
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
  await page.getByRole('link', { name: 'Orders', exact: true }).click();
  await expect(page).toHaveURL(/\/orders$/);
});

/** The builder, by way of the choice before it. */
async function startNewListing(page: Page) {
  await page.goto('/listings/new');
  await page.getByLabel('Channel').selectOption('LAZADA');
  await page.getByLabel('Destination').selectOption({ label: 'Thailand' });
  await page.getByLabel('Type').selectOption('DAILY_PACK');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Title', { exact: true }).fill('Not saved');
}

test('leaving a new listing for the choice of another kind asks first', async ({ page }) => {
  await logIn(page, 'operations');
  await startNewListing(page);
  await page.getByRole('link', { name: 'Choose another kind' }).click();
  const dialog = page.getByRole('dialog', { name: 'Leave without saving?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Stay' }).click();
  await expect(page).toHaveURL(/channel=LAZADA/);
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Not saved');
});

test('“back” from a new listing to the choice before it asks first', async ({ page }) => {
  await logIn(page, 'operations');
  await startNewListing(page);
  // It has the same path.
  await page.goBack();
  const dialog = page.getByRole('dialog', { name: 'Leave without saving?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Stay' }).click();
  await expect(page).toHaveURL(/channel=LAZADA/);
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Not saved');
  await page.goBack();
  await dialog.getByRole('button', { name: 'Leave' }).click();
  await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible();
  await expect(page).toHaveURL(/\/listings\/new$/);
});

test('a draft made from another listing isn’t left without asking either', async ({ page }) => {
  await logIn(page, 'operations');
  const { id } = await find(page, 'LAZADA', 'China Data Plan 1–50GB, 3–30 Days');
  await page.goto(`/listings/new?from=${id}`);
  const title = page.getByLabel('Title', { exact: true });
  await title.fill('Not saved');
  const dialog = page.getByRole('dialog', { name: 'Leave without saving?' });
  await page.getByRole('link', { name: 'Choose another kind' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Stay' }).click();
  await expect(title).toHaveValue('Not saved');
  await page.getByRole('link', { name: 'Choose another kind' }).click();
  await dialog.getByRole('button', { name: 'Leave' }).click();
  await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible();
});

test('the largest listing is used with the keyboard, on a phone-sized screen too', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await logIn(page, 'operations');
  const { id } = await find(page, 'WEBSITE', 'Hong Kong & Macau Daily eSIM, 1–30 Days');
  await page.goto(`/listings/${id}`);
  await expect(meter(page, 'Variations')).toContainText('120, without a limit');
  const hint = page.getByText('Scroll sideways to see it');
  await expect(hint).toBeVisible();
  await page.setViewportSize({ width: 6000, height: 844 });
  await expect(hint).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(hint).toBeVisible();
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

/** What is sent this way reaches the server, and its answer never comes back. */
async function loseAnswer(page: Page, method: string, path: string): Promise<() => Promise<void>> {
  const isIt = (url: URL) => url.pathname === path;
  await page.route(isIt, async (route) => {
    if (route.request().method() !== method) return route.continue();
    await route.fetch();
    await route.abort();
  });
  return () => page.unroute(isIt);
}

const mainAlert = (page: Page) => page.getByRole('main').getByRole('alert');

test('prices that Shopee refused, or has yet to take, are never called in sync', async ({ page }) => {
  await logIn(page, 'operations');
  const title = 'Vietnam Unlimited Data, 1–7 Days';
  const { id } = await find(page, 'SHOPEE', title);
  const { variations } = await admin<{
    variations: { priceMyr: string; product: { id: string } }[];
  }>(page, `/admin/listings/${id}`);
  const setPrices = (overrideMyr: (index: number) => string) =>
    admin(
      page,
      '/admin/prices',
      {
        channel: 'SHOPEE',
        changes: [2, 3].map((index) => ({
          productId: variations[index]!.product.id,
          overrideMyr: overrideMyr(index),
        })),
      },
      'PUT',
    );
  await mock('_scenario', { target: 'shopee.products', behaviour: 'refused' });
  await setPrices((index) => `7${index}.50`);
  const row = page.getByRole('row').filter({ hasText: title });
  await expect(async () => {
    await page.goto('/listings?channel=SHOPEE&status=LIVE&search=Vietnam+Unlimited');
    await expect(row).toContainText('Shopee did not take 2 prices', { timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(row).not.toContainText('In sync');

  await row.getByRole('link', { name: title }).click();
  await expect(page.getByText('Shopee did not take 2 prices')).toBeVisible();
  await expect(page.getByText('not sent again by themselves')).toBeVisible();
  await expect(page.getByText('In sync')).toHaveCount(0);

  // On their way, and nothing sends them, so that there is time to look.
  const setStatus = (status: string) =>
    sql(`UPDATE "ListingVariation" SET "pushStatus" = '${status}', "pushError" = NULL
      WHERE "listingId" = '${id}'`);
  await setStatus('PENDING');
  await page.goto('/listings?channel=SHOPEE&status=LIVE&search=Vietnam+Unlimited');
  await expect(row).toContainText('7 prices on their way');
  await expect(row).not.toContainText('In sync');
  await row.getByRole('link', { name: title }).click();
  await expect(page.getByText('7 prices on their way')).toBeVisible();
  await expect(page.getByText('looks again every few seconds')).toBeVisible();
  await setStatus('SYNCED');
  // Without a reload.
  await expect(page.getByText('In sync with Shopee')).toBeVisible();
  await expect(page.getByText('on their way')).toHaveCount(0);
});

for (const next of ['Reload', 'Save draft']) {
  test(`a save whose answer was lost, more typing, then ${next}: nothing is lost`, async ({ page }) => {
    await logIn(page, 'operations');
    const from = await detail(page, (await find(page, 'LAZADA', 'China Data Plan 1–50GB, 3–30 Days')).id);
    const id = await copyOf(page, from, 'LAZADA', `Answer lost, ${next}`);
    await page.goto(`/listings/${id}`);
    const title = page.getByLabel('Title', { exact: true });
    await title.fill('First words');
    const findAnswers = await loseAnswer(page, 'PUT', `/admin/listings/${id}`);
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(mainAlert(page)).toContainText('could not be reached');
    await findAnswers();
    expect((await detail(page, id)).title).toBe('First words');

    await title.fill('Second words');
    await cell(page, '1GB', '3 Days').click();
    if (next === 'Reload') await mainAlert(page).getByRole('button', { name: 'Reload' }).click();
    else await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(mainAlert(page)).toHaveCount(0);
    await expect(title).toHaveValue('Second words');
    await expect(cell(page, '1GB', '3 Days')).toHaveAttribute('aria-selected', 'false');
    if (next === 'Reload') await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByText('The draft is saved.')).toBeVisible();
    const saved = await detail(page, id);
    expect([saved.title, saved.variationCount]).toEqual(['Second words', 41]);
  });

  const nextForTitle = next === 'Reload' ? next : 'Save title';
  test(`a new title whose answer was lost, more typing, then ${nextForTitle}`, async ({ page }) => {
    await logIn(page, 'operations');
    const old = `Vietnam Daily 1GB/2GB/3GB, ${next === 'Reload' ? '1–3' : '4–12'} Days`;
    const { id } = await find(page, 'SHOPEE', old);
    await page.goto(`/listings/${id}`);
    const title = page.getByLabel('Title', { exact: true });
    const save = page.getByRole('button', { name: 'Save title' });
    await title.fill('First title');
    const findAnswers = await loseAnswer(page, 'PUT', `/admin/listings/${id}`);
    await save.click();
    await expect(mainAlert(page)).toContainText('could not be reached');
    await findAnswers();
    await title.fill(`Second title, ${next}`);
    if (next === 'Reload') await mainAlert(page).getByRole('button', { name: 'Reload' }).click();
    else await save.click();
    await expect(mainAlert(page)).toHaveCount(0);
    await expect(title).toHaveValue(`Second title, ${next}`);
    if (next === 'Reload') await save.click();
    await expect(page.getByRole('heading', { name: `Second title, ${next}` })).toBeVisible();
    expect((await detail(page, id)).title).toBe(`Second title, ${next}`);
  });
}

/** A Shopee draft with the products of a live listing, which is archived first. */
async function draftInPlaceOf(page: Page, title: string, newTitle: string): Promise<string> {
  const old = await find(page, 'SHOPEE', title);
  const from = await detail(page, old.id);
  await admin(page, `/admin/listings/${old.id}/archive`, { version: old.version });
  return copyOf(page, from, 'SHOPEE', newTitle);
}

test('the builder goes on after a publish that could not be read again', async ({ page }) => {
  await logIn(page, 'operations');
  const id = await draftInPlaceOf(page, 'Vietnam Daily 1GB/2GB/3GB, 15–30 Days', 'Not read again');
  await page.goto(`/listings/${id}`);
  await expect(publish(page)).toBeEnabled();
  const isReading = (url: URL) => url.pathname === `/admin/listings/${id}`;
  await page.route(isReading, (route) => route.abort());
  await publish(page).click();
  await expect(page.getByText(/^Sent to Shopee/)).toBeVisible();
  await expect(status(page)).toHaveText('Draft');

  await cell(page, '1GB', '15 Days').click();
  await expect(cell(page, '1GB', '15 Days')).toHaveAttribute('aria-selected', 'false');
  await page.unroute(isReading);
  // It is no draft any more, and nobody else did that.
  await page.getByRole('button', { name: 'Save draft' }).click();
  // The page itself has one too, about what it could not read.
  const alert = mainAlert(page).filter({ hasText: 'The listing has moved on since your last try.' });
  await expect(alert).toBeVisible();
  await expect(page.getByText('Someone else')).toHaveCount(0);
  await alert.getByRole('button', { name: 'Reload' }).click();
  await expect(status(page)).toHaveText(/Being published|Live/);
  await expect(cell(page, '1GB', '15 Days')).toHaveAttribute('aria-selected', 'false');
});

test('the builder goes on after Shopee has refused before the page looked', async ({ page }) => {
  await logIn(page, 'operations');
  const id = await draftInPlaceOf(page, 'Vietnam Unlimited Data, 8–30 Days', 'Refused at once');
  await page.goto(`/listings/${id}`);
  await expect(publish(page)).toBeEnabled();
  // The search for an item of before, and then the new one.
  await mock('_scenario', { target: 'shopee.products', behaviour: 'success' });
  await mock('_scenario', { target: 'shopee.products', behaviour: 'refused' });
  const isReading = (url: URL) => url.pathname === `/admin/listings/${id}`;
  await page.route(isReading, async (route) => {
    await expect
      .poll(async () => (await route.fetch()).text(), { timeout: 30_000 })
      .toContain('"status":"DRAFT"');
    await route.continue();
  });
  await publish(page).click();
  await expect(page.getByText('Shopee refused it')).toBeVisible({ timeout: 30_000 });
  await expect(status(page)).toHaveText('Draft');
  await page.unroute(isReading);

  await cell(page, 'Unlimited', '8 Days').click();
  await expect(cell(page, 'Unlimited', '8 Days')).toHaveAttribute('aria-selected', 'false');
  await page.getByLabel('Title', { exact: true }).fill('Repaired');
  await expect(publish(page)).toBeEnabled();
  await publish(page).click();
  await expect(status(page)).toHaveText('Live', { timeout: 40_000 });
  await expect(page.getByRole('heading', { name: 'Repaired' })).toBeVisible();
});

test('a new listing whose answer was lost is looked for before it is saved again', async ({ page }) => {
  await logIn(page, 'operations');
  const { id } = await find(page, 'LAZADA', 'China Data Plan 1–50GB, 3–30 Days');
  await page.goto(`/listings/new?from=${id}`);
  const title = page.getByLabel('Title', { exact: true });
  await title.fill('Perhaps saved');
  const findAnswers = await loseAnswer(page, 'POST', '/admin/listings');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(mainAlert(page)).toContainText('It isn’t certain whether the draft was saved');
  await expect(mainAlert(page).getByRole('button', { name: 'Reload' })).toHaveCount(0);
  await findAnswers();
  const opened = page.waitForEvent('popup');
  await mainAlert(page).getByRole('link').click();
  const list = await opened;
  await expect(list.getByRole('link', { name: 'Perhaps saved' })).toBeVisible();
  // What was entered is still there meanwhile.
  await expect(title).toHaveValue('Perhaps saved');
});

test('logging out with unsaved changes asks before the session ends', async ({ page }) => {
  await logIn(page, 'operations');
  const from = await detail(page, (await find(page, 'LAZADA', 'China Data Plan 1–50GB, 3–30 Days')).id);
  const id = await copyOf(page, from, 'LAZADA', 'Before logging out');
  await page.goto(`/listings/${id}`);
  const title = page.getByLabel('Title', { exact: true });
  await title.fill('Not saved yet');
  const dialog = page.getByRole('dialog', { name: 'Leave without saving?' });
  const logOut = page.getByRole('button', { name: 'Log out' });
  await logOut.click();
  await dialog.getByRole('button', { name: 'Stay' }).click();
  await expect(title).toHaveValue('Not saved yet');
  // Still logged in, so it can be saved.
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('The draft is saved.')).toBeVisible();

  await title.fill('Dropped');
  // If logging out fails, the next try to leave asks again.
  await page.route('**/admin/auth/logout', (route) => route.abort());
  await logOut.click();
  await dialog.getByRole('button', { name: 'Leave' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'could not be reached' })).toBeVisible();
  await page.unroute('**/admin/auth/logout');
  let hasBrowserAsked = false;
  page.on('dialog', (question) => {
    hasBrowserAsked = true;
    void question.accept();
  });
  await logOut.click();
  await dialog.getByRole('button', { name: 'Leave' }).click();
  await expect(page).toHaveURL(/\/login/);
  // Once is enough.
  expect(hasBrowserAsked).toBe(false);
});

test('a page that has stopped looking says so, and looks on when asked', async ({ page }) => {
  await logIn(page, 'operations');
  const { id } = await find(page, 'SHOPEE', 'Vietnam Data Plan 10–50GB, 3–30 Days');
  // Nothing sends them, so that they stay on their way.
  await sql(`UPDATE "ListingVariation" SET "pushStatus" = 'PENDING' WHERE "listingId" = '${id}'`);
  await page.clock.install();
  await page.goto(`/listings/${id}`);
  await expect(page.getByText('looks again every few seconds')).toBeVisible();
  await page.clock.fastForward('11:00');
  await expect(page.getByText('This page no longer looks by itself')).toBeVisible();
  await expect(page.getByText('looks again every few seconds')).toHaveCount(0);
  await page.getByRole('button', { name: 'Reload' }).click();
  await expect(page.getByText('looks again every few seconds')).toBeVisible();
  await page.clock.fastForward('11:00');
  await expect(page.getByText('This page no longer looks by itself')).toBeVisible();

  // It sees by chance that all is settled, as when someone comes back to the tab.
  const setStatus = (status: string) =>
    sql(`UPDATE "ListingVariation" SET "pushStatus" = '${status}' WHERE "listingId" = '${id}'`);
  const comeBack = async () => {
    await page.clock.fastForward('00:10');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  };
  await setStatus('SYNCED');
  await comeBack();
  await expect(page.getByText('In sync with Shopee')).toBeVisible();
  // Then it looks for whatever is next.
  await setStatus('PENDING');
  await comeBack();
  await expect(page.getByText('looks again every few seconds')).toBeVisible();
  await setStatus('SYNCED');
  await page.clock.fastForward('00:05');
  await expect(page.getByText('In sync with Shopee')).toBeVisible();
});

test('the list is filtered by whether it is over a limit', async ({ page }) => {
  await logIn(page, 'finance');
  const { id, title } = await find(page, 'SHOPEE', 'Singapore Daily 1GB/2GB/3GB, 15–30 Days');
  await sql(`UPDATE "Listing" SET "limitBreach" = true WHERE id = '${id}'`);
  await page.goto('/listings?channel=SHOPEE&search=Singapore+Daily');
  const link = page.getByRole('link', { name: title });
  await expect(page.getByRole('row').filter({ hasText: title })).toContainText('held back');
  await page.getByLabel('Over a limit').selectOption({ label: 'No' });
  await expect(link).toHaveCount(0);
  await expect(page.getByRole('row').nth(1)).toBeVisible();
  await page.getByLabel('Over a limit').selectOption({ label: 'Yes' });
  await expect(link).toBeVisible();
  await expect(page.getByRole('row')).toHaveCount(2);
  await sql(`UPDATE "Listing" SET "limitBreach" = false WHERE id = '${id}'`);

  // As the dashboard leads to it.
  await sql(`UPDATE "Listing" SET "marketplaceStatus" = 'FAILED' WHERE id = '${id}'`);
  await page.getByLabel('Over a limit').selectOption({ label: 'All' });
  await page.getByLabel('At its marketplace').selectOption({ label: 'Has a problem' });
  await expect(page.getByRole('row')).toHaveCount(2);
  await expect(link).toBeVisible();
  await sql(`UPDATE "Listing" SET "marketplaceStatus" = 'SYNCED' WHERE id = '${id}'`);
});

test('the focus goes to what was done, also if a later look overtakes the reading after it', async ({
  page,
}) => {
  await logIn(page, 'operations');
  const { id } = await find(page, 'SHOPEE', 'China Unlimited Data, 8–30 Days');
  // The page looks again by itself because of the prices, and has a form that goes away.
  await sql(`UPDATE "ListingVariation" SET "pushStatus" = 'PENDING' WHERE "listingId" = '${id}'`);
  await sql(`UPDATE "Listing" SET "marketplaceStatus" = 'FAILED' WHERE id = '${id}'`);
  await page.goto(`/listings/${id}`);
  const again = page.getByRole('button', { name: 'Tell Shopee again' });
  await expect(again).toBeVisible();

  const held: (() => Promise<void>)[] = [];
  const isReading = (url: URL) => url.pathname === `/admin/listings/${id}`;
  await page.route(isReading, async (route) => {
    const response = await route.fetch();
    held.push(() => route.fulfill({ response }));
  });
  const told = page.waitForResponse((response) => response.url().endsWith('/sync'));
  await again.press('Enter');
  await told;
  // The reading after it, and a look that started before or after that one.
  await expect.poll(() => held.length, { timeout: 20_000 }).toBeGreaterThan(1);
  await held[0]!();
  // Long enough for the page to have taken the first in, and dropped it.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));
  await Promise.all(held.slice(1).map((answer) => answer()));
  await expect(again).toHaveCount(0);
  const message = page.getByRole('status').filter({ hasText: 'We are telling Shopee again' });
  await expect(message).toBeVisible();
  await expect(message).toBeFocused();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
