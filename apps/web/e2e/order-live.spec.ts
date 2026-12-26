import { expect, type Page, type Route, test } from '@playwright/test';
import { admin, logIn, mock, placeOrder, providerReportsIssued } from './helpers.ts';

// An order that changes by itself: what its purchases say, and when the page looks again.

/** The purchase's own item, which is inside the eSIM's. */
const purchaseRow = (page: Page, number: number) =>
  page
    .getByRole('listitem')
    .filter({ hasText: `Purchase ${number}` })
    .last();
const ADVICE = /buy again (later|in)|refund the buyer|top it up/i;

async function failedOrder(page: Page) {
  await mock('_scenario', { target: 'create', behaviour: 'issue_fail:5044' });
  const order = await placeOrder({ status: 'NEEDS_ATTENTION' });
  await logIn(page, 'admin');
  await page.goto(`/orders/${order.id}`);
  await expect(purchaseRow(page, 1)).toContainText('Buy again later, or refund the buyer');
  return order;
}

/**
 * Lets the provider answer again, and waits for the purchase that had no answer: still open, its
 * next send would take what a later test has told the mock.
 */
async function letItFinish(page: Page, orderId: string) {
  await mock('_scenario/clear', {});
  interface View {
    items: { units: { purchases: { status: string }[] }[] }[];
  }
  const open = async () => {
    const { items } = await admin<View>(page, `/admin/orders/${orderId}`);
    return items
      .flatMap(({ units }) => units.flatMap(({ purchases }) => purchases))
      .filter(({ status }) => status === 'CREATED' || status === 'SUBMITTED').length;
  };
  await expect.poll(open, { timeout: 60_000 }).toBe(0);
}

async function buyAgain(page: Page) {
  await page.getByRole('button', { name: 'Buy again' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Buy again' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

test('once a retry worked, the failed purchase keeps only its cause', async ({ page }) => {
  await failedOrder(page);
  await buyAgain(page);
  await expect(page.getByTestId('order-status')).toHaveText('Delivered');
  await expect(purchaseRow(page, 1)).toContainText('the provider has no eSIM card available');
  await expect(purchaseRow(page, 1)).not.toContainText(ADVICE);
});

test('a purchase that was sold after all says so, and what it cost', async ({ page }) => {
  const order = await failedOrder(page);
  // The second attempt gets no answer, so it is still open when the first turns out to be bought.
  await mock('_scenario', { target: 'create', behaviour: 'fail:2000', count: 1000 });
  try {
    await buyAgain(page);
    interface View {
      items: {
        units: {
          purchases: { attemptNo: number; channelOrderNo: string; providerOrderNo: string }[];
        }[];
      }[];
    }
    const { items } = await admin<View>(page, `/admin/orders/${order.id}`);
    const first = items[0]!.units[0]!.purchases.find(({ attemptNo }) => attemptNo === 1)!;
    await providerReportsIssued(first.channelOrderNo, first.providerOrderNo);
    await expect(purchaseRow(page, 1)).toContainText('the provider sold it after all');
    await expect(purchaseRow(page, 1)).toContainText('costs USD 2.88');
    await expect(page.getByRole('listitem').filter({ hasText: ADVICE })).toHaveCount(0);
  } finally {
    // The open attempt sends no more once another was sold: it only asks for its order.
    await mock('_scenario/clear', {});
  }
});

test('a refusal of a purchase that is still open asks for nothing', async ({ page }) => {
  // No answer at first, then a refusal, which an earlier send may make untrue.
  await mock('_scenario', { target: 'create', behaviour: 'fail:2000' });
  await mock('_scenario', { target: 'create', behaviour: 'fail:4010' });
  const order = await placeOrder({ status: 'PROCESSING' });
  await logIn(page, 'admin');
  await page.goto(`/orders/${order.id}`);
  await expect(purchaseRow(page, 1)).toContainText(
    'so far, our balance at the provider is too low. We are still asking the provider',
    { timeout: 30_000 },
  );
  await expect(purchaseRow(page, 1)).not.toContainText(ADVICE);
});

test('the page looks again only while something is on its way', async ({ page }) => {
  await mock('_scenario', { target: 'create', behaviour: 'fail:2000', count: 1000 });
  const order = await placeOrder({ status: 'PROCESSING' });
  await page.clock.install();
  await logIn(page, 'admin');
  try {
    let looks = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === `/admin/orders/${order.id}`) looks += 1;
    });
    await page.goto(`/orders/${order.id}`);
    await expect(page.getByTestId('order-status')).toHaveText('In progress');
    /** How often it asks in the next 20 seconds. */
    const looksIn20s = async () => {
      const before = looks;
      await page.clock.runFor(20_000);
      // Whatever those seconds started has been noted by the time the page answers this.
      await page.evaluate(() => 0);
      return looks - before;
    };
    const goesOn = () =>
      expect
        .poll(async () => {
          await page.clock.runFor(5_000);
          return looks;
        })
        .toBeGreaterThan(looks);
    await goesOn();

    // Not while a dialog is open.
    await page.getByRole('button', { name: 'Correct the email' }).click();
    const email = page.getByRole('dialog').getByLabel('Email');
    await email.fill('being-typed@example.com');
    expect(await looksIn20s()).toBe(0);
    await expect(email).toHaveValue('being-typed@example.com');
    await page.keyboard.press('Escape');
    await goesOn();

    // Not while the tab is hidden.
    const show = (state: string) =>
      page.evaluate((state) => {
        Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
    await show('hidden');
    expect(await looksIn20s()).toBe(0);
    await show('visible');
    await goesOn();

    // Not after 10 minutes.
    await page.clock.fastForward('11:00');
    await looksIn20s();
    expect(await looksIn20s()).toBe(0);
  } finally {
    await letItFinish(page, order.id);
  }
});

test('a slow answer is waited for before the next look', async ({ page }) => {
  await mock('_scenario', { target: 'create', behaviour: 'fail:2000', count: 1000 });
  const order = await placeOrder({ status: 'PROCESSING' });
  await page.clock.install();
  await logIn(page, 'admin');
  const path = `/admin/orders/${order.id}`;
  try {
    await page.goto(`/orders/${order.id}`);
    await expect(page.getByTestId('order-status')).toHaveText('In progress');

    // From here on, each look is answered only when the test says so.
    const held: Route[] = [];
    let looks = 0;
    await page.route(
      (url) => url.pathname === path,
      (route) => void held.push(route),
    );
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === path) looks += 1;
    });
    const runFor = async (ms: number) => {
      await page.clock.runFor(ms);
      // Whatever that time started has been noted by the time the page answers this.
      await page.evaluate(() => 0);
    };
    const nextLook = () =>
      expect
        .poll(async () => {
          await runFor(1_000);
          return held.length;
        })
        .toBeGreaterThan(0);
    /** The oldest look gets its answer, with `buyerName` as the buyer. */
    const answer = async (buyerName: string) => {
      const route = held.shift()!;
      const response = await route.fetch();
      const body = (await response.json()) as object;
      await route.fulfill({ response, json: { ...body, buyerName } });
    };

    // Much longer than the wait between two looks.
    await nextLook();
    await runFor(20_000);
    expect(looks).toBe(1);
    await answer('Slow Answer');
    await expect(page.getByText('Slow Answer')).toBeVisible();

    // A look that failed is followed by the next one too.
    await nextLook();
    await held.shift()!.abort();
    await nextLook();
    await runFor(20_000);
    expect(looks).toBe(3);

    // A tab that is hidden while a look is open asks no more, until it is shown again.
    const show = (state: string) =>
      page.evaluate((state) => {
        Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
    await show('hidden');
    await answer('While Hidden');
    await expect(page.getByText('While Hidden')).toBeVisible();
    await runFor(20_000);
    expect(looks).toBe(3);
    await show('visible');
    await nextLook();

    // Nor does a page that was left while a look was open.
    await page.getByRole('link', { name: 'All orders' }).click();
    await expect(page.getByRole('heading', { name: 'Orders' })).toBeVisible();
    const before = looks;
    while (held.length > 0) await answer('Too Late'); // eslint-disable-line no-await-in-loop
    await runFor(20_000);
    expect(looks).toBe(before);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await letItFinish(page, order.id);
  }
});

test('a settled order is not looked at again', async ({ page }) => {
  const order = await placeOrder();
  await page.clock.install();
  await logIn(page, 'admin');
  await page.goto(`/orders/${order.id}`);
  await expect(page.getByTestId('profit-state')).toHaveText('Final');
  let looks = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === `/admin/orders/${order.id}`) looks += 1;
  });
  await page.clock.runFor(30_000);
  await page.evaluate(() => 0);
  expect(looks).toBe(0);
});
