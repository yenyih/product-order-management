import { type Browser, expect, type Page, test } from '@playwright/test';
import { admin, logIn, mock, type Role, sql } from './helpers.ts';

// Each test has a destination or a channel of its own, as they all share the seeded prices.

interface Price {
  productId: string;
  productCode: string;
  name: string;
  defaultMyr: string;
  overrideMyr: string | null;
  priceMyr: string;
  destination: { id: string; name: string };
  listing: { id: string; title: string } | null;
  push: { status: string } | null;
}

const query = (values: Record<string, string>) => new URLSearchParams(values).toString();
/** What the API has, by product code. */
const pricesOf = async (page: Page, filters: Record<string, string>) =>
  (await admin<{ items: Price[] }>(page, `/admin/prices?${query({ limit: '100', ...filters })}`)).items;
const setPrices = (page: Page, channel: string, changes: [string, string | null][]) =>
  admin(
    page,
    '/admin/prices',
    { channel, changes: changes.map(([productId, overrideMyr]) => ({ productId, overrideMyr })) },
    'PUT',
  );

const row = (page: Page, { productCode }: { productCode: string }) =>
  page.getByRole('row').filter({ hasText: productCode });
const input = (page: Page, price: { productCode: string }) => row(page, price).getByRole('textbox');
const bar = (page: Page) => page.getByRole('region', { name: 'Unsaved prices' });
const save = (page: Page) => bar(page).getByRole('button', { name: 'Save prices' });
const said = (page: Page, text: string) =>
  expect(page.getByRole('status').filter({ hasText: text })).toBeVisible();

async function asSomeoneElse(browser: Browser, role: Role, work: (page: Page) => Promise<void>) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await logIn(page, role);
  await work(page);
  await context.close();
}

test('prices of two pages are changed, one is undone, and the rest is saved as one set', async ({
  page,
}) => {
  await logIn(page, 'operations');
  await page.getByRole('link', { name: 'Prices', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Prices' })).toBeVisible();
  await page.getByRole('link', { name: 'Lazada' }).click();
  await page.getByLabel('Destination').selectOption({ label: 'China' });
  const { id } = (await admin<{ destinations: { id: string; name: string }[] }>(
    page,
    '/admin/listings/choices',
  )).destinations.find(({ name }) => name === 'China')!;
  const all = await pricesOf(page, { channel: 'LAZADA', destination: id });
  const [first, second, third] = all;
  const onNextPage = all[60]!;
  // Operations is told that something is below cost, but not what it costs.
  await expect(row(page, first!)).toBeVisible();
  await expect(page.getByRole('columnheader', { name: /Cost|Margin/ })).toHaveCount(0);

  await input(page, first!).fill('150');
  await input(page, second!).fill('160.5');
  await input(page, third!).fill('170');
  await expect(bar(page)).toContainText('3 prices changed on Lazada');
  await page.getByRole('link', { name: 'Next page' }).click();
  await expect(row(page, onNextPage)).toBeVisible();
  await input(page, onNextPage).fill('180.25');
  await expect(bar(page)).toContainText('4 prices changed on Lazada');
  // A filter keeps them too, and so does another channel, which has its own.
  await page.getByLabel('Part of the code or name').fill(first!.productCode);
  await page.getByRole('button', { name: 'Search' }).click();
  await expect(page.getByRole('row')).toHaveCount(2);
  await expect(input(page, first!)).toHaveValue('150');
  await page.getByRole('link', { name: 'Shopee' }).click();
  await expect(input(page, first!)).toHaveValue('');
  await expect(bar(page)).toContainText('Not saved yet on Lazada: 4 prices');
  await page.goBack();
  await expect(bar(page)).toContainText('4 prices changed on Lazada');

  // One that is not on this page.
  await bar(page).getByText('Show the changes').click();
  await bar(page).getByRole('button', { name: `Undo ${third!.name}` }).click();
  await expect(bar(page)).toContainText('3 prices changed on Lazada');

  const sent = page.waitForRequest((request) => request.method() === 'PUT');
  await save(page).click();
  const body = (await sent).postDataJSON() as { changes: object[] };
  expect(body.changes).toHaveLength(3);
  await said(page, '3 prices saved');
  await expect(bar(page)).toContainText('No changes');
  const saved = await pricesOf(page, { channel: 'LAZADA', overridden: 'true' });
  const overrides = new Map(saved.map((each) => [each.productCode, each.overrideMyr]));
  expect(overrides.get(first!.productCode)).toBe('150.00');
  expect(overrides.get(second!.productCode)).toBe('160.50');
  expect(overrides.get(onNextPage.productCode)).toBe('180.25');
  expect(overrides.has(third!.productCode)).toBe(false);
});

test('an override goes with a button, and not by emptying the field', async ({ page }) => {
  await logIn(page, 'operations');
  const [price] = await pricesOf(page, { channel: 'WEBSITE', search: 'Hong Kong' });
  await setPrices(page, 'WEBSITE', [[price!.productId, '99.90']]);
  await page.goto(`/prices?view=WEBSITE&search=${price!.productCode}`);
  await expect(input(page, price!)).toHaveValue('99.90');
  await input(page, price!).fill('');
  await expect(row(page, price!)).toContainText('press “Remove override”');
  await expect(save(page)).toBeDisabled();

  await row(page, price!).getByRole('button', { name: 'Remove override' }).click();
  await expect(row(page, price!)).toContainText(`MYR ${price!.defaultMyr}`);
  await save(page).click();
  // Buyers on the website see it at once, and nothing is sent anywhere.
  await said(page, '1 price saved. Buyers see it at once');
  await expect(input(page, price!)).toHaveValue('');
  expect((await pricesOf(page, { channel: 'WEBSITE', search: price!.productCode }))[0]).toMatchObject({
    overrideMyr: null,
  });
});

for (const role of ['operations', 'admin'] as const) {
  test(`a price below cost has to be confirmed: ${role}`, async ({ page }) => {
    await logIn(page, role);
    const search = role === 'admin' ? 'Vietnam' : 'Thailand';
    const [first, second] = await pricesOf(page, { channel: 'WEBSITE', search });
    await page.goto(`/prices?view=WEBSITE&search=${search}`);
    await input(page, first!).fill('0.01');
    await input(page, second!).fill('0.02');
    await save(page).click();
    const alert = bar(page).getByRole('alert');
    await expect(alert).toContainText('below what the eSIMs cost');
    await expect(bar(page)).toContainText(first!.productCode);
    await expect(bar(page)).toContainText(second!.productCode);
    // Only who may see costs is told them.
    if (role === 'admin') await expect(bar(page)).toContainText('costs MYR');
    else await expect(bar(page)).not.toContainText('costs MYR');
    expect((await pricesOf(page, { channel: 'WEBSITE', search }))[0]!.overrideMyr).toBeNull();

    // What was confirmed is what was listed: another change has to be confirmed anew.
    const confirm = bar(page).getByLabel('Save these below cost');
    await confirm.check();
    await input(page, second!).fill('0.03');
    await expect(confirm).toHaveCount(0);
    await input(page, second!).fill('0.02');
    await expect(confirm).toHaveCount(0);
    await input(page, second!).fill('0.03');
    await save(page).click();
    await confirm.check();
    await save(page).click();
    await said(page, '2 prices saved');
    await expect(row(page, first!)).toContainText('Below cost');
    await setPrices(page, 'WEBSITE', [
      [first!.productId, null],
      [second!.productId, null],
    ]);
  });
}

test('a price that Shopee did not take says why, and is sent again', async ({ page }) => {
  await logIn(page, 'operations');
  const [price] = await pricesOf(page, { channel: 'SHOPEE', search: 'China' });
  const listing = price!.listing!;
  await mock('_scenario', { target: 'shopee.products', behaviour: 'refused' });
  await page.goto(`/prices?view=SHOPEE&search=${price!.productCode}`);
  await input(page, price!).fill(`${price!.priceMyr.split('.')[0]}.99`);
  await save(page).click();
  // Without a reload.
  await expect(row(page, price!)).toContainText('Not taken', { timeout: 30_000 });
  await expect(row(page, price!)).toContainText('Message:');

  // The page of the listing leads here.
  await page.goto(`/listings/${listing.id}`);
  await page.getByRole('link', { name: 'Open these prices' }).click();
  await expect(page.getByRole('heading', { name: 'Prices' })).toBeVisible();
  await expect(page.getByRole('row')).toHaveCount(2);
  await row(page, price!).getByRole('button', { name: 'Send again' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Send again' }).click();
  await said(page, '1 price of');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByLabel('Part of the code or name').fill(price!.productCode);
  await page.getByRole('button', { name: 'Search' }).click();
  await expect(row(page, price!)).toContainText('Synced', { timeout: 40_000 });
});

test('a lost connection and a colleague leave what was typed, and are named', async ({
  page,
  browser,
}) => {
  await logIn(page, 'operations');
  const [first, second] = await pricesOf(page, { channel: 'WEBSITE', search: 'Singapore' });
  await page.goto('/prices?view=WEBSITE&search=Singapore');
  await input(page, first!).fill('61');
  await input(page, second!).fill('62');
  // The server takes them, but its answer is lost.
  await page.route('**/admin/prices', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    await route.fetch();
    await route.abort();
  });
  await save(page).click();
  await expect(bar(page).getByRole('alert')).toContainText('could not be reached');
  await expect(input(page, first!)).toHaveValue('61');
  await page.unroute('**/admin/prices');
  await asSomeoneElse(browser, 'admin', (other) =>
    setPrices(other, 'WEBSITE', [[second!.productId, '70.00']]).then(() => undefined),
  );
  await bar(page).getByRole('button', { name: 'Reload' }).click();
  // The first is as it was sent, and the second is someone else's by now.
  await expect(row(page, second!)).toContainText('Someone else has set it to MYR 70.00');
  await expect(row(page, first!)).not.toContainText('Someone else');
  await expect(input(page, second!)).toHaveValue('62');
  // Also where the row may be on another page.
  await bar(page).getByText('Show the changes').click();
  await expect(bar(page).getByRole('listitem')).toContainText('Someone else has set it to MYR 70.00');
  await save(page).click();
  await said(page, '1 price saved');
  await setPrices(page, 'WEBSITE', [
    [first!.productId, null],
    [second!.productId, null],
  ]);
});

test('leaving with unsaved prices asks first, but not for another page of the list', async ({ page }) => {
  await logIn(page, 'operations');
  await page.getByRole('link', { name: 'Prices', exact: true }).click();
  await page.getByRole('link', { name: 'Lazada' }).click();
  // Until then the prices of the website are still there.
  await expect(page.getByLabel('At Lazada')).toBeVisible();
  const field = page.getByRole('row').nth(1).getByRole('textbox');
  await field.fill('321');
  await expect(bar(page)).toContainText('1 price changed on Lazada');
  const dialog = page.getByRole('dialog', { name: 'Leave without saving?' });
  await page.getByRole('link', { name: 'Next page' }).click();
  await expect(page.getByRole('link', { name: 'First page' })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await page.goBack();
  await expect(field).toHaveValue('321');
  // Nor for a filter, and back from it.
  await page.getByLabel('Has an override').selectOption({ label: 'Yes' });
  await expect(page).toHaveURL(/overridden=true/);
  await expect(bar(page)).toContainText('1 price changed on Lazada');
  await expect(dialog).toHaveCount(0);
  await page.goBack();
  await expect(field).toHaveValue('321');
  await page.goBack();
  await expect(bar(page)).toContainText('Not saved yet on Lazada: 1 price');
  await expect(dialog).toHaveCount(0);
  // This one leaves the screen.
  await page.goBack();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Stay' }).click();
  await expect(page).toHaveURL(/\/prices$/);
  await expect(bar(page)).toContainText('Not saved yet on Lazada: 1 price');
  await page.getByRole('link', { name: 'Orders', exact: true }).click();
  await dialog.getByRole('button', { name: 'Leave' }).click();
  await expect(page.getByRole('heading', { name: 'Orders' })).toBeVisible();
});

test('Finance sees costs and margins, and changes nothing', async ({ page }) => {
  await logIn(page, 'finance');
  await page.goto('/prices?view=SHOPEE');
  await expect(page.getByRole('columnheader', { name: 'Cost' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Margin' })).toBeVisible();
  await expect(page.getByRole('row').nth(1)).toBeVisible();
  await expect(page.getByRole('main').getByRole('textbox')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Save|Remove|Send again/ })).toHaveCount(0);
});

test('prices are filtered by what needs someone', async ({ page }) => {
  await logIn(page, 'operations');
  const [price] = await pricesOf(page, { channel: 'SHOPEE', search: 'Hong Kong' });
  await sql(`UPDATE "Listing" SET "limitBreach" = true WHERE id = '${price!.listing!.id}'`);
  await page.goto('/prices?view=SHOPEE');
  await page.getByLabel('Listing over a limit').selectOption({ label: 'Yes' });
  await expect(page.getByRole('row').nth(1)).toContainText('Over the limit');
  await expect(page.getByRole('row').nth(1)).toContainText(price!.destination.name);
  await sql(`UPDATE "Listing" SET "limitBreach" = false WHERE id = '${price!.listing!.id}'`);
  await page.getByLabel('Listing over a limit').selectOption({ label: 'All' });
  await page.getByLabel('Below cost').selectOption({ label: 'Yes' });
  await expect(page.getByText('No price fits these filters.')).toBeVisible();
});

/** The server takes the prices once, but its answer is lost. */
async function loseNextAnswer(page: Page) {
  await page.route(
    '**/admin/prices',
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
}
const reload = (page: Page) => bar(page).getByRole('button', { name: 'Reload' }).click();
const undoRow = (page: Page, price: Price) =>
  row(page, price).getByRole('button', { name: `Undo ${price.name}` });

test('an override that was saved though the answer was lost can be removed', async ({ page }) => {
  await logIn(page, 'operations');
  const price = (await pricesOf(page, { channel: 'WEBSITE', search: 'Singapore' }))[10]!;
  await page.goto(`/prices?view=WEBSITE&search=${price.productCode}`);
  await input(page, price).fill(near(price, '77'));
  await loseNextAnswer(page);
  await save(page).click();
  await expect(bar(page).getByRole('alert')).toContainText('could not be reached');
  await reload(page);
  // It is saved, so there is nothing left to do.
  await expect(bar(page)).toContainText('No changes');
  await expect(undoRow(page, price)).toHaveCount(0);

  await row(page, price).getByRole('button', { name: 'Remove override' }).click();
  await expect(row(page, price)).toContainText('The override is removed when you save.');
  await expect(row(page, price)).not.toContainText('Someone else');
  await expect(undoRow(page, price)).toBeVisible();
  await expect(bar(page)).toContainText('1 price changed on Website');
  await save(page).click();
  await said(page, '1 price saved');
  const [now] = await pricesOf(page, { channel: 'WEBSITE', search: price.productCode });
  expect(now!.overrideMyr).toBeNull();
});

test('the old price typed again replaces the one that a colleague has set since', async ({
  page,
  browser,
}) => {
  await logIn(page, 'operations');
  const price = (await pricesOf(page, { channel: 'WEBSITE', search: 'Singapore' }))[11]!;
  await setPrices(page, 'WEBSITE', [[price.productId, '90.00']]);
  await page.goto(`/prices?view=WEBSITE&search=${price.productCode}`);
  await input(page, price).fill('95');
  await asSomeoneElse(browser, 'admin', (other) =>
    setPrices(other, 'WEBSITE', [[price.productId, '92.00']]).then(() => undefined),
  );
  // Nothing arrives, and the page reads again.
  await page.route('**/admin/prices', (route) => route.abort(), { times: 1 });
  await save(page).click();
  await reload(page);
  await expect(row(page, price)).toContainText('Someone else has set it to MYR 92.00');
  await input(page, price).fill('90');
  await expect(row(page, price)).toContainText('Saving yours replaces that');
  await expect(bar(page)).toContainText('1 price changed on Website');
  await expect(undoRow(page, price)).toBeVisible();
  await save(page).click();
  await said(page, '1 price saved');
  const [now] = await pricesOf(page, { channel: 'WEBSITE', search: price.productCode });
  expect(now!.overrideMyr).toBe('90.00');
  await setPrices(page, 'WEBSITE', [[price.productId, null]]);
});

/** Keeps the saving of a channel waiting until `go` is told how it ends. */
async function holdSaving(page: Page, channel: string) {
  let go!: (how: 'send' | 'fail') => void;
  const how = new Promise<'send' | 'fail'>((resolve) => (go = resolve));
  await page.route('**/admin/prices', async (route) => {
    const body = route.request().postDataJSON() as { channel: string } | null;
    if (body?.channel !== channel) return route.fallback();
    if ((await how) === 'send') await route.continue();
    else await route.abort();
  });
  return go;
}
const tab = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Channel' }).getByRole('link', { name });
/** Near what it is, so that no limit of a listing is in the way. */
const near = ({ priceMyr }: Price, cents: string) => `${priceMyr.split('.')[0]}.${cents}`;

/** Changes the same product on Lazada and on Shopee, and saves it slowly on Lazada. */
async function startTwoChannels(page: Page, index: number, cents: string) {
  await logIn(page, 'operations');
  const lazada = (await pricesOf(page, { channel: 'LAZADA', search: 'Vietnam' }))[index]!;
  const search = lazada.productCode;
  const shopee = (await pricesOf(page, { channel: 'SHOPEE', search }))[0]!;
  await page.goto(`/prices?view=SHOPEE&search=${search}`);
  await input(page, shopee).fill(near(shopee, cents));
  await tab(page, 'Lazada').click();
  await expect(input(page, lazada)).toHaveValue('');
  await input(page, lazada).fill(near(lazada, cents));
  const go = await holdSaving(page, 'LAZADA');
  await save(page).click();
  await expect(input(page, lazada)).toBeDisabled();
  await tab(page, 'Shopee').click();
  await expect(bar(page)).toContainText('1 price changed on Shopee');
  return { lazada, shopee, go, search };
}

test('what is undone on one channel while another is saved stays undone', async ({ page }) => {
  const { lazada, shopee, go, search } = await startTwoChannels(page, 0, '77');
  await expect(bar(page)).toContainText('Still saving on Lazada: 1 price');
  await bar(page).getByRole('button', { name: 'Undo all' }).click();
  await expect(bar(page)).toContainText('No changes');
  go('send');
  await said(page, 'we are sending it to Lazada');
  await expect(bar(page)).toContainText('No changes');
  await expect(bar(page)).not.toContainText('Lazada');
  await expect(input(page, shopee)).toHaveValue('');
  await tab(page, 'Lazada').click();
  await expect(input(page, lazada)).toHaveValue(near(lazada, '77'));
  await expect(bar(page)).toContainText('No changes');
  await setPrices(page, 'LAZADA', [[lazada.productId, null]]);
  expect((await pricesOf(page, { channel: 'SHOPEE', search }))[0]!.overrideMyr).toBeNull();
});

test('two channels are saved at once, and neither brings the other’s back', async ({ page }) => {
  const { lazada, shopee, go, search } = await startTwoChannels(page, 1, '66');
  const goShopee = await holdSaving(page, 'SHOPEE');
  await save(page).click();
  await expect(input(page, shopee)).toBeDisabled();
  go('send');
  await said(page, 'we are sending it to Lazada');
  // That one is done, and this one isn't.
  await expect(bar(page)).not.toContainText('Lazada');
  await expect(input(page, shopee)).toBeDisabled();
  await expect(bar(page)).toContainText('1 price changed on Shopee');
  goShopee('send');
  await said(page, 'we are sending it to Shopee');
  // It does not take the place of the other one, which someone may not have read yet.
  await said(page, 'we are sending it to Lazada');
  await expect(bar(page)).toContainText('No changes');
  await expect(bar(page)).not.toContainText('Lazada');
  await expect(input(page, shopee)).toBeEnabled();
  const [onLazada] = await pricesOf(page, { channel: 'LAZADA', search });
  const [onShopee] = await pricesOf(page, { channel: 'SHOPEE', search });
  expect(onLazada!.overrideMyr).toBe(near(lazada, '66'));
  expect(onShopee!.overrideMyr).toBe(near(shopee, '66'));
  await setPrices(page, 'LAZADA', [[lazada.productId, null]]);
  await setPrices(page, 'SHOPEE', [[shopee.productId, null]]);
});

test('a save that fails on a channel no longer shown is said, and explained there', async ({ page }) => {
  const { lazada, go } = await startTwoChannels(page, 2, '55');
  go('fail');
  await expect(bar(page).getByRole('alert')).toContainText(
    'Saving on Lazada has stopped, and it isn’t certain whether the prices were saved.',
  );
  await expect(bar(page)).toContainText('1 price changed on Shopee');
  await bar(page).getByRole('link', { name: 'Perhaps not saved on Lazada: 1 price' }).click();
  await expect(bar(page).getByRole('alert')).toContainText('could not be reached');
  await expect(input(page, lazada)).toBeEnabled();
  await expect(input(page, lazada)).toHaveValue(near(lazada, '55'));
});

test('a list that was opened during a save shows what was saved', async ({ page }) => {
  await logIn(page, 'operations');
  const price = (await pricesOf(page, { channel: 'WEBSITE', search: 'Vietnam' }))[10]!;
  await page.goto('/prices?view=WEBSITE&search=Vietnam');
  await input(page, price).fill(near(price, '77'));
  const go = await holdSaving(page, 'WEBSITE');
  await save(page).click();
  await page.getByLabel('Part of the code or name').fill(price.productCode);
  await page.getByRole('button', { name: 'Search' }).click();
  await expect(page.getByRole('row')).toHaveCount(2);
  go('send');
  await said(page, '1 price saved');
  await expect(input(page, price)).toHaveValue(near(price, '77'));
  await expect(row(page, price)).toContainText(`MYR ${near(price, '77')}`);
  await setPrices(page, 'WEBSITE', [[price.productId, null]]);
});

test('prices are only sent again for a listing that is live', async ({ page }) => {
  await logIn(page, 'operations');
  const price = (await pricesOf(page, { channel: 'LAZADA', search: 'Singapore' }))[0]!;
  const { id } = price.listing!;
  const set = (status: string, push: string) =>
    sql(`BEGIN; UPDATE "Listing" SET status = '${status}' WHERE id = '${id}';
      UPDATE "ListingVariation" SET "pushStatus" = '${push}'
        WHERE "listingId" = '${id}' AND "productId" = '${price.productId}'; COMMIT`);
  await set('PUBLISHING', 'FAILED');
  await page.goto(`/prices?view=LAZADA&search=${price.productCode}`);
  await expect(row(page, price)).toContainText('Not taken');
  await expect(row(page, price)).toContainText('Being published');
  await expect(row(page, price).getByRole('button', { name: 'Send again' })).toHaveCount(0);
  await set('LIVE', 'FAILED');
  await page.reload();
  await expect(row(page, price).getByRole('button', { name: 'Send again' })).toBeVisible();
  await set('LIVE', 'SYNCED');
});
