import { expect, type Page, test } from '@playwright/test';
import {
  admin,
  logIn,
  mock,
  placeOrder,
  PRODUCT,
  providerReportsIssued,
  requestRefund,
  sql,
} from './helpers.ts';

// Every action sent from its screen: what the screen then says, and what the API then has.
// Each test has an order of its own, so that a failure names the action that broke.

interface OrderView {
  status: string;
  buyerEmail: string | null;
  channelConfirmedAt: string | null;
  attention: { code: string }[];
  items: {
    units: {
      id: string;
      status: string;
      purchases: {
        status: string;
        channelOrderNo: string;
        providerOrderNo: string | null;
        providerCreditUsd: string | null;
      }[];
      deliveries: { medium: string; status: string }[];
    }[];
  }[];
}

interface RefundView {
  status: string;
  lines: {
    unit: { id: string } | null;
    buyerRefundMyr: string | null;
    providerCreditUsd: string | null;
    usage: { atRequest: string; checkedAt: string | null };
  }[];
}

const orderOf = (page: Page, id: string) => admin<OrderView>(page, `/admin/orders/${id}`);
const unitsOf = async (page: Page, id: string) =>
  (await orderOf(page, id)).items.flatMap(({ units }) => units);
const attentionOf = async (page: Page, id: string) =>
  (await orderOf(page, id)).attention.map(({ code }) => code);
const refundOf = (page: Page, id: string) => admin<RefundView>(page, `/admin/refunds/${id}`);

/** A marketplace order as the mock takes it in. Returns the marketplace's number. */
async function orderAt(
  marketplace: 'shopee' | 'lazada',
  { quantity = 1, ...more }: { quantity?: number; state?: string; currency?: string } = {},
): Promise<string> {
  const sku = `${marketplace === 'shopee' ? 'SHP' : 'LZD'}-${PRODUCT}`;
  const made = await mock(`_${marketplace}/create`, { items: [{ sku, quantity }], ...more });
  return (made as { id: string }).id;
}

/** Our id of a marketplace order, once it is here and meets `isThere`. */
async function idOf(
  page: Page,
  orderNumber: string,
  isThere: (order: OrderView) => boolean,
): Promise<string> {
  let found = '';
  await expect
    .poll(
      async () => {
        const { items } = await admin<{ items: { id: string }[] }>(
          page,
          `/admin/orders?orderNumber=${orderNumber}`,
        );
        found = items[0]?.id ?? '';
        return found !== '' && isThere(await orderOf(page, found));
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  return found;
}

/** Presses the button on the page, then the one in the dialog that it opens. */
async function send(page: Page, open: string, submit: string): Promise<void> {
  await page.getByRole('button', { name: open, exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: submit, exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

const said = (page: Page, text: string) =>
  expect(page.getByRole('status').filter({ hasText: text })).toBeVisible();
const status = (page: Page) => page.getByTestId('order-status');

/** An order that Shopee has already sent off when we first see it, so that its eSIMs are held. */
async function heldOrder(page: Page, quantity: number): Promise<string> {
  const orderNumber = await orderAt('shopee', { quantity, state: 'completed' });
  const id = await idOf(page, orderNumber, ({ attention }) =>
    attention.some(({ code }) => code === 'FIRST_SEEN_LATE'),
  );
  await page.goto(`/orders/${id}`);
  return id;
}

test('buying held eSIMs', async ({ page }) => {
  await logIn(page, 'operations');
  const id = await heldOrder(page, 2);
  await send(page, 'Buy the held eSIMs', 'Buy');
  await said(page, '2 eSIMs ordered from the provider.');
  await expect(status(page)).toHaveText('Delivered');
  const units = await unitsOf(page, id);
  expect(units.map(({ purchases }) => purchases.length)).toEqual([1, 1]);
  expect(await attentionOf(page, id)).toEqual([]);
});

test('closing held eSIMs without buying', async ({ page }) => {
  await logIn(page, 'operations');
  const id = await heldOrder(page, 1);
  await page.getByRole('button', { name: 'Close without buying' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Reason').fill('Served by hand');
  await dialog.getByRole('button', { name: 'Close without buying' }).click();
  await said(page, '1 eSIM closed without buying.');
  await expect(page.getByText('Cancelled', { exact: true }).first()).toBeVisible();
  const [unit] = await unitsOf(page, id);
  expect(unit).toMatchObject({ status: 'CANCELLED', purchases: [] });
  expect(await attentionOf(page, id)).toEqual([]);
});

test('sending the link again', async ({ page }) => {
  await logIn(page, 'operations');
  // The chat doesn't answer, and by then has not answered for more than 24 hours.
  await mock('_scenario', { target: 'lazada.chat', behaviour: 'timeout_after_accept' });
  const orderNumber = await orderAt('lazada');
  await expect
    .poll(
      () =>
        sql(`UPDATE "DeliveryAttempt" SET "createdAt" = "createdAt" - interval '25 hours'
             WHERE status = 'PENDING' AND "unitId" IN (
               SELECT u.id FROM "EsimUnit" u
               JOIN "OrderItem" i ON i.id = u."orderItemId"
               JOIN "Order" o ON o.id = i."orderId"
               WHERE o."externalOrderId" = '${orderNumber}') RETURNING 1`),
      { timeout: 30_000, intervals: [200] },
    )
    .toContain('1');
  const id = await idOf(page, orderNumber, ({ attention }) =>
    attention.some(({ code }) => code === 'DELIVERY_FAILED'),
  );

  await page.goto(`/orders/${id}`);
  await send(page, 'Send again', 'Send again');
  await said(page, 'The link is being sent again.');
  await expect(status(page)).toHaveText('Delivered');
  const [unit] = await unitsOf(page, id);
  expect(unit!.deliveries[0]).toMatchObject({ medium: 'CHAT', status: 'SENT' });
  expect(await attentionOf(page, id)).not.toContain('DELIVERY_FAILED');
});

test('marking the link as sent by staff', async ({ page }) => {
  await logIn(page, 'operations');
  // Shopee won't pass the message on, so staff have to reach the buyer.
  await mock('_scenario', { target: 'shopee.chat', behaviour: 'refused' });
  const id = await idOf(page, await orderAt('shopee'), ({ attention }) =>
    attention.some(({ code }) => code === 'NO_BUYER_EMAIL'),
  );
  await page.goto(`/orders/${id}`);
  await send(page, 'Mark as sent', 'Yes, mark as sent');
  await said(page, '1 eSIM marked as delivered.');
  await expect(status(page)).toHaveText('Delivered');
  const [unit] = await unitsOf(page, id);
  expect(unit!.status).toBe('DELIVERED');
  expect(unit!.deliveries[0]).toMatchObject({ medium: 'STAFF_LINK', status: 'SENT' });
});

test('telling the marketplace again', async ({ page }) => {
  await logIn(page, 'operations');
  // Lazada doesn't answer, and by then we have tried for more than 24 hours.
  await mock('_scenario', { target: 'lazada.fulfil', behaviour: 'timeout_after_accept' });
  const orderNumber = await orderAt('lazada');
  await expect
    .poll(
      () =>
        sql(`UPDATE "OutboxEvent" SET "publishedAt" = "publishedAt" - interval '25 hours'
             WHERE type = 'order.fulfilled' AND "publishedAt" IS NOT NULL AND "entityId" = (
               SELECT id::text FROM "Order" WHERE "externalOrderId" = '${orderNumber}') RETURNING 1`),
      { timeout: 30_000, intervals: [200] },
    )
    .toContain('1');
  const id = await idOf(page, orderNumber, ({ attention }) =>
    attention.some(({ code }) => code === 'CONFIRM_FAILED'),
  );

  await page.goto(`/orders/${id}`);
  await send(page, 'Tell the marketplace again', 'Tell it again');
  await said(page, 'We are telling the marketplace again');
  await expect.poll(async () => (await orderOf(page, id)).channelConfirmedAt).not.toBeNull();
  expect(await attentionOf(page, id)).not.toContain('CONFIRM_FAILED');
  // The worker told it after the page had read the order.
  await page.reload();
  await expect(page.getByText('Lazada told')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tell the marketplace again' })).toHaveCount(0);
});

test('reading a failed import again', async ({ page }) => {
  await logIn(page, 'operations');
  // An order in another currency is given up at once.
  const orderNumber = await orderAt('shopee', { currency: 'SGD' });
  const failed = async () => {
    const { items } = await admin<{ items: { externalId: string }[] }>(
      page,
      '/admin/marketplace-fetches',
    );
    return items.map(({ externalId }) => externalId);
  };
  await expect.poll(failed, { timeout: 30_000 }).toContain(orderNumber);

  await page.goto('/failed-imports');
  const row = page.getByRole('row').filter({ hasText: orderNumber });
  // So that the next try waits, instead of failing for good again before we have looked.
  await mock('_scenario', { target: 'shopee.orders', behaviour: 'fail', count: 100 });
  try {
    await row.getByRole('button', { name: 'Try again' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Try again' }).click();
    await said(page, `We are reading order ${orderNumber} from Shopee again.`);
    await expect(row).toHaveCount(0);
    expect(await failed()).not.toContain(orderNumber);
  } finally {
    await mock('_scenario/clear', {});
  }
});

test('correcting the buyer’s email', async ({ page }) => {
  const order = await placeOrder();
  await logIn(page, 'operations');
  await page.goto(`/orders/${order.id}`);
  await page.getByRole('button', { name: 'Correct the email' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Email').fill(`right-${order.email}`);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await said(page, 'The link from before no longer works. No eSIM is waiting to be sent');
  await expect(page.getByText(`right-${order.email}`)).toBeVisible();
  expect((await orderOf(page, order.id)).buyerEmail).toBe(`right-${order.email}`);
});

test('recording and correcting the credit for a spare eSIM', async ({ page }) => {
  await mock('_scenario', { target: 'create', behaviour: 'issue_fail:5044' });
  const order = await placeOrder({ status: 'NEEDS_ATTENTION' });
  await logIn(page, 'admin');
  await page.goto(`/orders/${order.id}`);
  await send(page, 'Buy again', 'Buy again');
  await expect(status(page)).toHaveText('Delivered');
  // The first purchase went through after all.
  const [unit] = await unitsOf(page, order.id);
  const first = unit!.purchases.find(({ status }) => status === 'FAILED')!;
  await providerReportsIssued(first.channelOrderNo, first.providerOrderNo!);
  const spare = async () =>
    (await unitsOf(page, order.id))[0]!.purchases.find(({ status }) => status === 'SURPLUS');
  await expect.poll(spare).toBeDefined();
  await page.reload();

  const record = async (button: string, amount: string, saved: string) => {
    await page.getByRole('button', { name: button }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Provider credit (USD)').fill(amount);
    await dialog.getByRole('button', { name: 'Record credit' }).click();
    await expect(dialog).toHaveCount(0);
    await said(page, 'The credit is recorded.');
    await expect(page.getByText(`credit USD ${saved}`)).toBeVisible();
    expect((await spare())!.providerCreditUsd).toBe(saved);
  };
  await record('Record credit', '1.5', '1.50');
  await record('Correct credit', '2', '2.00');
});

/** A refund that the provider has been asked about. */
async function refundToDecide(page: Page): Promise<string> {
  const order = await placeOrder();
  const refundId = await requestRefund(order, order.unitIds);
  await expect
    .poll(async () => (await refundOf(page, refundId)).lines[0]!.usage.checkedAt)
    .not.toBeNull();
  await page.goto(`/refunds/${refundId}`);
  return refundId;
}

test('correcting the credit of a refund', async ({ page }) => {
  await logIn(page, 'admin');
  const refundId = await refundToDecide(page);
  await page.getByLabel('Refund to the buyer (MYR)').fill('17.28');
  await page.getByRole('button', { name: 'Approve refund' }).click();
  await page.getByLabel('Payment reference').fill('BANK-0002');
  await page.getByRole('button', { name: 'Mark buyer as refunded' }).click();
  const amount = page.getByLabel('Provider credit (USD)');
  await amount.fill('0');
  await page.getByRole('button', { name: 'Record credit' }).click();
  await expect(page.getByTestId('refund-status')).toHaveText('Closed');

  await page.getByRole('button', { name: 'Correct the credit' }).click();
  await amount.fill('1.25');
  await page.getByRole('button', { name: 'Save the correction' }).click();
  await said(page, 'The provider’s credit is recorded.');
  await expect(page.getByText('USD 1.25')).toBeVisible();
  expect((await refundOf(page, refundId)).lines[0]!.providerCreditUsd).toBe('1.25');
});

test('approving without knowing whether the eSIM was used', async ({ page }) => {
  await logIn(page, 'admin');
  await mock('_scenario', { target: 'profile', behaviour: 'fail:2000', count: 100 });
  try {
    const refundId = await refundToDecide(page);
    await page.getByLabel('Refund to the buyer (MYR)').fill('10');
    await page.getByLabel('I decide without knowing').check();
    await page.getByRole('button', { name: 'Approve refund' }).click();
    await said(page, 'Approved.');
    await expect(page.getByTestId('refund-status')).toHaveText('Approved');
    const { status, lines } = await refundOf(page, refundId);
    expect(status).toBe('APPROVED');
    expect(lines[0]!.usage.atRequest).toBe('UNKNOWN');
    expect(lines[0]!.buyerRefundMyr).toBe('10.00');
  } finally {
    await mock('_scenario/clear', {});
  }
});
