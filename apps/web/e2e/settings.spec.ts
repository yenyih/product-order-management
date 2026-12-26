import { type Browser, expect, type Page, test } from '@playwright/test';
import { admin, logIn, type Role } from './helpers.ts';

interface Settings {
  pricing: { id: string; markup: string; usdMyrRate: string };
  channels: { channel: string; estimatedFeePct: string }[];
}
const settingsOf = (page: Page) => admin<Settings>(page, '/admin/settings');
const setPricing = async (page: Page, markup: string, usdMyrRate: string) => {
  const { pricing } = await settingsOf(page);
  const body = { markup, usdMyrRate, basedOn: pricing.id, confirmBelowCost: true };
  await admin(page, '/admin/settings/pricing', body, 'PUT');
};

async function asSomeoneElse(browser: Browser, role: Role, work: (page: Page) => Promise<unknown>) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await logIn(page, role);
  await work(page);
  await context.close();
}

const effects = (page: Page) => page.getByRole('region', { name: 'What would change' });
const rate = (page: Page) => page.getByLabel('MYR for USD 1');
const save = (page: Page) => page.getByRole('button', { name: 'Save markup and rate' });
const said = (page: Page, text: string) =>
  expect(page.getByRole('status').filter({ hasText: text })).toBeVisible();

// Every price depends on these, so each test puts them back.
test.afterEach(async ({ page }) => {
  const { pricing } = await settingsOf(page);
  if (pricing.markup !== '1.5' || pricing.usdMyrRate !== '4') await setPricing(page, '1.5', '4');
});

test('a new rate shows what it would change, and a colleague’s newer one is not overwritten', async ({
  page,
  browser,
}) => {
  await logIn(page, 'admin');
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(save(page)).toBeDisabled();
  await rate(page).fill('4.1');
  // At least all but the few overrides that other tests have made.
  await expect(effects(page)).toContainText(/Website: 5\d\d prices/);
  await expect(effects(page)).toContainText(/Shopee: [345]\d\d prices/);
  await expect(save(page)).toBeEnabled();

  await asSomeoneElse(browser, 'admin', (other) => setPricing(other, '1.6', '4'));
  await save(page).click();
  const alert = page.getByRole('main').getByRole('alert');
  await expect(alert.first()).toContainText('Someone else has changed the settings meanwhile');
  await expect(rate(page)).toHaveValue('4.1');
  await page.getByRole('button', { name: 'Reload' }).click();
  await expect(alert.filter({ hasText: 'has changed this since' })).toContainText('markup 1.6, MYR 4 for USD 1');
  await expect(rate(page)).toHaveValue('4.1');
  await expect(save(page)).toBeDisabled();
  expect((await settingsOf(page)).pricing).toMatchObject({ markup: '1.6', usdMyrRate: '4' });

  await page.getByRole('button', { name: 'Go on with mine' }).click();
  await expect(save(page)).toBeEnabled();
  await save(page).click();
  await said(page, 'Saved. The website has the new prices');
  expect((await settingsOf(page)).pricing).toMatchObject({ markup: '1.5', usdMyrRate: '4.1' });
  // Nothing is left to be asked about.
  await page.getByRole('link', { name: 'Orders', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Orders' })).toBeVisible();
});

test('a rate names the listings that it would take over their limit, and can’t be saved', async ({ page }) => {
  await logIn(page, 'admin');
  // An override on Shopee stays while the cheapest of its listing gets cheaper.
  const listings = await admin<{ items: { id: string; title: string }[] }>(
    page,
    '/admin/listings?channel=SHOPEE&status=LIVE&search=China+Daily+1GB%2F2GB%2F3GB%2C+4',
  );
  const { title, id } = listings.items[0]!;
  const { variations } = await admin<{
    variations: { option1: string; option2: string; product: { id: string } }[];
  }>(page, `/admin/listings/${id}`);
  const dearest = variations.find(({ option1, option2 }) => option1 === '3GB' && option2 === '12 Days')!;
  const setOverride = (overrideMyr: string | null) =>
    admin(
      page,
      '/admin/prices',
      { channel: 'SHOPEE', changes: [{ productId: dearest.product.id, overrideMyr }] },
      'PUT',
    );
  await setOverride('120.00');
  await page.goto('/settings');
  await rate(page).fill('3.9');
  await expect(effects(page)).toContainText(title);
  await expect(effects(page)).toContainText('3GB, 12 Days would cost MYR 120.00, and 1GB, 4 Days MYR 16.85');
  await expect(save(page)).toBeDisabled();

  // It is worked out again by itself once the limit is another one,
  const shopee = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Shopee' }) });
  const setRatio = async (ratio: string) => {
    await shopee.getByLabel('Dearest price over cheapest').fill(ratio);
    await shopee.getByRole('button', { name: 'Save Shopee' }).click();
    await expect(shopee.getByRole('button', { name: 'Save Shopee' })).toBeDisabled();
  };
  await setRatio('8');
  await expect(effects(page)).toContainText('Shopee:');
  await expect(effects(page)).not.toContainText(title);
  await expect(save(page)).toBeEnabled();
  await setRatio('7');
  await expect(effects(page)).toContainText(title);
  await expect(save(page)).toBeDisabled();
  // and on demand after a price was changed elsewhere.
  await setOverride(null);
  await effects(page).getByRole('button', { name: 'Check again' }).click();
  await expect(save(page)).toBeEnabled();
  await expect(effects(page)).not.toContainText(title);
  await rate(page).fill('4');
  await expect(effects(page)).toHaveCount(0);
});

test('what falls below cost is listed, and has to be confirmed', async ({ page }) => {
  await logIn(page, 'admin');
  const { items } = await admin<{ items: { productId: string; productCode: string }[] }>(
    page,
    '/admin/prices?channel=LAZADA&search=Singapore&limit=1',
  );
  const { productId, productCode } = items[0]!;
  const setOverride = (overrideMyr: string | null) =>
    admin(
      page,
      '/admin/prices',
      { channel: 'LAZADA', changes: [{ productId, overrideMyr }], confirmBelowCost: true },
      'PUT',
    );
  await setOverride('0.50');
  await page.goto('/settings');
  await rate(page).fill('4.2');
  await expect(effects(page)).toContainText(`${productCode} on Lazada: MYR 0.50, costs MYR`);
  await expect(save(page)).toBeDisabled();
  await effects(page).getByLabel('Save these below cost all the same').check();
  await save(page).click();
  await said(page, 'Saved.');

  await page.getByLabel('Markup').fill('0.9');
  await expect(effects(page)).toContainText('every default price is below');
  await expect(save(page)).toBeDisabled();
  await page.getByLabel('Markup').fill('x');
  await expect(page.getByText('Enter a number such as 4.05')).toBeVisible();
  await page.getByLabel('Markup').fill('1.5');
  await setOverride(null);
});

/** Prices of 0.50 on Lazada, which are below cost, or none with null. */
async function setCheap(page: Page, products: { productId: string }[], overrideMyr: string | null) {
  const changes = products.map(({ productId }) => ({ productId, overrideMyr }));
  await admin(page, '/admin/prices', { channel: 'LAZADA', changes, confirmBelowCost: true }, 'PUT');
}
const cheapest = async (page: Page) =>
  (
    await admin<{ items: { productId: string; productCode: string }[] }>(
      page,
      '/admin/prices?channel=LAZADA&search=Singapore&limit=2',
    )
  ).items;
const confirmation = (page: Page) => effects(page).getByLabel('Save these below cost all the same');
/** Someone else saves first, and this person goes on with their own values. */
async function goOnAfterAColleague(page: Page, browser: Browser) {
  await asSomeoneElse(browser, 'admin', (other) => setPricing(other, '1.6', '4'));
  await save(page).click();
  await page.getByRole('button', { name: 'Reload' }).click();
  await page.getByRole('button', { name: 'Go on with mine' }).click();
}

test('a tick for below cost does not outlast a colleague’s newer setting', async ({ page, browser }) => {
  await logIn(page, 'admin');
  const [first] = await cheapest(page);
  await setCheap(page, [first!], '0.50');
  await page.goto('/settings');
  await rate(page).fill('4.1');
  await confirmation(page).check();
  await expect(save(page)).toBeEnabled();
  await goOnAfterAColleague(page, browser);
  await expect(effects(page)).toContainText(first!.productCode);
  await expect(confirmation(page)).not.toBeChecked();
  await expect(save(page)).toBeDisabled();
  await setCheap(page, [first!], null);
});

test('what was asked when saving gives way to a newer list', async ({ page, browser }) => {
  await logIn(page, 'admin');
  const [first, second] = await cheapest(page);
  await page.goto('/settings');
  await rate(page).fill('4.1');
  await expect(save(page)).toBeEnabled();
  // Since the preview.
  await setCheap(page, [first!], '0.50');
  await save(page).click();
  await expect(effects(page)).toContainText(first!.productCode);
  await expect(save(page)).toBeDisabled();
  await confirmation(page).check();
  await setCheap(page, [second!], '0.50');
  await goOnAfterAColleague(page, browser);
  await expect(effects(page)).toContainText(second!.productCode);
  await expect(effects(page)).toContainText(first!.productCode);
  await expect(confirmation(page)).not.toBeChecked();
  await expect(save(page)).toBeDisabled();
  await setCheap(page, [first!, second!], null);
});

test('the fee and the limits of a channel', async ({ page, browser }) => {
  await logIn(page, 'admin');
  await page.goto('/settings');
  const shopee = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Shopee' }) });
  const saveShopee = shopee.getByRole('button', { name: 'Save Shopee' });
  await shopee.getByLabel('Fee of the channel').fill('12.5');
  await saveShopee.click();
  await said(page, 'The settings of Shopee are saved.');
  expect((await settingsOf(page)).channels).toContainEqual(
    expect.objectContaining({ channel: 'SHOPEE', estimatedFeePct: '12.5' }),
  );

  await shopee.getByLabel('Most variations').fill('10');
  await saveShopee.click();
  await expect(shopee.getByRole('alert')).toContainText('48 variations, the limit is 10');
  await shopee.getByLabel('Most variations').fill('50');

  await shopee.getByLabel('Fee of the channel').fill('11');
  await asSomeoneElse(browser, 'admin', (other) =>
    admin(
      other,
      '/admin/settings/channels/SHOPEE',
      { estimatedFeePct: '13', maxVariations: 50, maxPriceRatio: '7' },
      'PUT',
    ),
  );
  await saveShopee.click();
  await expect(shopee.getByRole('alert')).toContainText('Someone else has changed this since');
  await shopee.getByRole('button', { name: 'Reload' }).click();
  await expect(shopee.getByRole('alert').filter({ hasText: 'fee 13%' })).toBeVisible();
  await expect(shopee.getByLabel('Fee of the channel')).toHaveValue('11');
  await shopee.getByRole('button', { name: 'Take theirs' }).click();
  await expect(shopee.getByLabel('Fee of the channel')).toHaveValue('13');
  await shopee.getByLabel('Fee of the channel').fill('10');
  await saveShopee.click();
  await said(page, 'The settings of Shopee are saved.');
});
