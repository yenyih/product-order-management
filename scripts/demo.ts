// Walks through the main cases on a running stack (`docker compose up --build --wait`) and exits 1
// on the first wrong result. It uses only the API and the controls of the mocks, never the database.
// Every run makes orders of its own, so it can run again and again.
// Needs no installed packages, so it also runs as `docker compose run --rm demo`.

const env = (name: string, fallback: string) => process.env[name] || fallback;
const API = env('DEMO_API_URL', `http://127.0.0.1:${env('API_HOST_PORT', '3000')}`);
const MOCKS = env('DEMO_MOCKS_URL', `http://127.0.0.1:${env('MOCKS_HOST_PORT', '4000')}`);
const ORIGIN = env('WEB_ORIGIN', `http://localhost:${env('WEB_HOST_PORT', '3001')}`);
const WEBSITE = { 'x-api-key': env('WEBSITE_API_KEY', 'local-only-website-key') };

/** China 1GB/Day for 4 days: costs USD 2.88 = MYR 11.52, sells at MYR 17.28. */
const CHINA = 'A-0047-ES-AU-K7-MQ-D-4D/60D-1GB';
const PRICE = '17.28';
const RUN = `DEMO-${Date.now().toString(36).toUpperCase()}`;

// ---------------------------------------------------------------- What the API answers

interface Finance {
  earnedMyr: string;
  costMyr: string;
  providerCreditMyr: string;
  buyerRefundMyr: string;
  profitMyr: string;
  state: 'ESTIMATED' | 'FINAL';
  waitsFor: { code: string }[];
}
interface Unit {
  id: string;
  status: string;
  purchases: { status: string; attemptNo: number; sendCount: number; failureCode: string | null }[];
  refundId: string | null;
}
interface Order {
  id: string;
  orderNumber: string;
  status: string;
  orderedAt: string;
  finance: Finance | null;
  refunds: { id: string }[];
  items: { units: Unit[] }[];
}
interface Refund {
  status: string;
  lines: {
    id: string;
    unit: { id: string } | null;
    usage: { atRequest: string; checkedAt: string | null };
    suggestedRefundMyr: string | null;
  }[];
}
interface Page {
  items: { units: { status: string; qrCode: string | null }[] }[];
}
interface PriceRow {
  productId: string;
  productCode: string;
  priceMyr: string;
  overrideMyr: string | null;
  push: { status: string; lastAcceptedMyr: string | null } | null;
}
type Headers = Record<string, string>;

// ---------------------------------------------------------------- Helpers

class WrongResult extends Error {}

function check(what: string, actual: unknown, expected: unknown): void {
  const [got, wanted] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (got !== wanted) throw new WrongResult(`${what}: expected ${wanted}, got ${got}`);
  console.log(`  ok  ${what}: ${typeof actual === 'string' ? actual : got}`);
}

async function send(url: string, method: string, headers: Headers, body?: unknown) {
  const response = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  }).catch(() => {
    throw new WrongResult(`No answer from ${new URL(url).origin}. Is everything started?`);
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as unknown, response };
}

/** The answer, or an error if the call is refused. */
async function call<T>(url: string, method = 'GET', headers: Headers = {}, body?: unknown): Promise<T> {
  const reply = await send(url, method, headers, body);
  if (reply.status >= 300) {
    const path = new URL(url).pathname.replace(/order-page\/.*/, 'order-page/...');
    throw new WrongResult(`${method} ${path} answered ${reply.status} ${JSON.stringify(reply.body)}`);
  }
  return reply.body as T;
}
const control = <T = unknown>(path: string, body: object = {}) =>
  call<T>(`${MOCKS}/${path}`, 'POST', {}, body);
/** What the next call that the mocks get of this kind does. */
const next = (target: string, behaviour: string) => control('_scenario', { target, behaviour });

/** Asks again until it fits, for at most `seconds`. */
async function until<T>(
  what: string,
  ask: () => Promise<T>,
  fits: (value: T) => boolean,
  seconds = 60,
): Promise<T> {
  const end = Date.now() + seconds * 1000;
  const again = async (): Promise<T> => {
    const value = await ask();
    if (fits(value)) return value;
    if (Date.now() > end) {
      throw new WrongResult(`${what}: not within ${seconds} s`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    return again();
  };
  return again();
}

async function login(role: string): Promise<Headers> {
  const { status, body, response } = await send(`${API}/admin/auth/login`, 'POST', { Origin: ORIGIN }, {
    email: `${role}@example.com`,
    password: env(`SEED_${role.toUpperCase()}_PASSWORD`, `local-only-${role}`),
  });
  if (status !== 200) throw new WrongResult(`Login as ${role} answered ${status} ${JSON.stringify(body)}`);
  return { Origin: ORIGIN, Cookie: response.headers.get('set-cookie')!.split(';')[0]! };
}

const websiteOrder = (orderId: string, quantity: number) => ({
  orderId,
  buyerName: 'Demo Buyer',
  buyerEmail: 'buyer@example.com',
  paidAt: new Date().toISOString(),
  items: [{ lineId: '1', sku: `WEB-${CHINA}`, quantity, unitPriceMyr: PRICE }],
});
const place = (order: object) => send(`${API}/v1/orders`, 'POST', WEBSITE, order);

const unitsOf = (order: Order) => order.items.flatMap((item) => item.units);
const statuses = (order: Order) => unitsOf(order).map((unit) => unit.status);
const codesOf = ({ finance }: Order) => finance?.waitsFor.map(({ code }) => code) ?? [];
const profitOf = ({ finance }: Order) =>
  finance &&
  `${finance.earnedMyr} earned - ${finance.costMyr} cost + ${finance.providerCreditMyr} credit = ${finance.profitMyr} ${finance.state}`;
/** What the provider sold for an order of ours, by the order number that we sent. */
const soldBy = async (orderNumber: string) =>
  (await call<{ channelOrderNo: string }[]>(`${MOCKS}/_orders`)).filter((order) =>
    order.channelOrderNo.includes(`-${orderNumber}-`),
  );

const step = (title: string) => console.log(`\n${title}`);

// ---------------------------------------------------------------- The walk

async function main(): Promise<void> {
  console.log(`Demo ${RUN} against ${API}. Takes a minute or two.`);
  await control('_scenario/clear');
  const [admin, operations, finance] = await Promise.all([
    login('admin'),
    login('operations'),
    login('finance'),
  ]);
  const read = (id: string) => call<Order>(`${API}/admin/orders/${id}`, 'GET', admin);
  const find = async (orderNumber: string) => {
    const query = new URLSearchParams({ orderNumber });
    const { items } = await call<{ items: { id: string }[] }>(`${API}/admin/orders?${query}`, 'GET', admin);
    return items[0] && read(items[0].id);
  };
  const delivered = (id: string) =>
    until('delivery', () => read(id), (order) => statuses(order).every((status) => status === 'DELIVERED'));
  const final = (id: string, seconds?: number) =>
    until('final profit', () => read(id), (order) => order.finance?.state === 'FINAL', seconds);
  const pageOf = async (id: string) => {
    const { url } = await call<{ url: string }>(`${API}/admin/orders/${id}/page-link`, 'POST', operations, {});
    const page = await call<Page>(`${API}/v1/order-page/${url.split('/').at(-1)}`);
    return page.items.flatMap((item) => item.units);
  };
  const refundOf = (id: string) => call<Refund>(`${API}/admin/refunds/${id}`, 'GET', admin);
  const credit = (lineId: string, amountUsd: string) =>
    call(`${API}/admin/refund-lines/${lineId}/credit`, 'POST', finance, { amountUsd });

  step('1. The website sends a paid order for 3 eSIMs');
  const three = websiteOrder(`${RUN}-1`, 3);
  const placed = await place(three);
  check('answer to a new order', placed.status, 201);
  const threeId = (placed.body as { id: string }).id;
  await delivered(threeId);
  check('eSIMs bought from the provider', (await soldBy(three.orderId)).length, 3);
  const pages = await pageOf(threeId);
  check('different QR codes on the page of the buyer', new Set(pages.map((unit) => unit.qrCode)).size, 3);

  step('2. The website sends the same order again');
  check('answer to the repeat', (await place(three)).status, 200);
  const changed = await place({ ...three, items: [{ ...three.items[0], quantity: 2 }] });
  check('answer to the same number with other contents', changed.status, 409);
  check('eSIMs bought', (await soldBy(three.orderId)).length, 3);

  step('3. The provider sends its webhook twice');
  await next('create', 'duplicate_webhook');
  const twice = (await place(websiteOrder(`${RUN}-2`, 1))).body as { id: string };
  const once = await delivered(twice.id);
  check('attempts to buy', unitsOf(once)[0]!.purchases.length, 1);
  check('eSIMs bought', (await soldBy(`${RUN}-2`)).length, 1);

  step('4. The provider takes an order, but its answer never comes. Then one that it answers with a fault');
  await next('create', 'timeout_after_accept');
  const silent = (await place(websiteOrder(`${RUN}-3A`, 1))).body as { id: string };
  check('attempts to buy, without an answer', unitsOf(await delivered(silent.id))[0]!.purchases.length, 1);
  await next('create', 'fail:2000');
  const fault = (await place(websiteOrder(`${RUN}-3B`, 1))).body as { id: string };
  const [again] = unitsOf(await delivered(fault.id));
  check('attempts to buy, after the fault', again!.purchases.length, 1);
  check('times this one was sent, with the same key', again!.purchases[0]!.sendCount, 2);
  check('eSIMs bought', [(await soldBy(`${RUN}-3A`)).length, (await soldBy(`${RUN}-3B`)).length], [1, 1]);

  step('5. Our balance at the provider is too low. Staff top it up and try again');
  await next('create', 'fail:4010');
  const poor = (await place(websiteOrder(`${RUN}-4`, 1))).body as { id: string };
  const failed = await until('failure', () => read(poor.id), (order) => statuses(order)[0] === 'FAILED');
  check('status of the order', failed.status, 'NEEDS_ATTENTION');
  check('code of the provider', unitsOf(failed)[0]!.purchases[0]!.failureCode, '4010');
  const estimate = await until('profit', () => read(poor.id), (order) => order.finance !== null);
  check('profit, with the eSIM still to be bought', profitOf(estimate), '17.28 earned - 11.52 cost + 0.00 credit = 5.76 ESTIMATED');
  await call(`${API}/admin/units/${unitsOf(failed)[0]!.id}/retry-purchase`, 'POST', operations, {});
  check('attempts to buy', unitsOf(await delivered(poor.id))[0]!.purchases.length, 2);
  check('profit', profitOf(await final(poor.id)), '17.28 earned - 11.52 cost + 0.00 credit = 5.76 FINAL');

  step('6. Orders come in from Shopee and Lazada');
  // Its first question about the money fails, so that the next one is not a day away.
  await next('shopee.finance', 'fail');
  const sell = async (channel: 'shopee' | 'lazada', quantity: number) => {
    const sku = `${channel === 'shopee' ? 'SHP' : 'LZD'}-${CHINA}`;
    const item = { sku, quantity, price: PRICE };
    const { id } = await control<{ id: string }>(`_${channel}/create`, { items: [item] });
    const order = await until(`order from ${channel}`, () => find(id), (found) => found !== undefined);
    return { number: id, id: order!.id };
  };
  const shopee = await sell('shopee', 1);
  const lazada = await sell('lazada', 3);
  await control('_shopee/push', { id: shopee.number });
  await control('_lazada/push', { id: lazada.number });
  check('Shopee units, after its push came twice', statuses(await delivered(shopee.id)), ['DELIVERED']);
  check('Lazada units, after its push came twice', statuses(await delivered(lazada.id)), Array(3).fill('DELIVERED'));
  check('eSIMs bought for Shopee', (await soldBy(shopee.number)).length, 1);
  check('eSIMs bought for Lazada', (await soldBy(lazada.number)).length, 3);

  step('7. The profit goes from estimated to final');
  const open = await until('estimate', () => read(shopee.id), (order) => order.finance !== null);
  check('Shopee, less our estimate of its fee', profitOf(open), '15.55 earned - 11.52 cost + 0.00 credit = 4.03 ESTIMATED');
  await control('_shopee/settlement', { id: shopee.number, amount: '15.10' });
  await control('_shopee/change', { id: shopee.number, state: 'completed' });
  console.log('  ... Shopee completes the order and pays MYR 15.10. We ask again after 30 s or more');
  check(
    'Shopee, by what it paid',
    profitOf(await final(shopee.id, 150)),
    '15.10 earned - 11.52 cost + 0.00 credit = 3.58 FINAL',
  );

  step('8. Refund before activation (website)');
  const unused = unitsOf(await read(twice.id))[0]!;
  const asked = await call<{ id: string }>(`${API}/v1/orders/${RUN}-2/refunds`, 'POST', WEBSITE, {
    requestKey: `${RUN}-2`,
    unitIds: [unused.id],
    reason: 'Trip cancelled',
  });
  check('QR code on the page while staff decide', (await pageOf(twice.id))[0]!.qrCode, null);
  const known = await until('usage', () => refundOf(asked.id), ({ lines }) => lines[0]!.usage.checkedAt !== null);
  check('usage, as the provider says', known.lines[0]!.usage.atRequest, 'NOT_ACTIVATED');
  const decision = { lines: [{ unitId: unused.id, buyerRefundMyr: PRICE }] };
  const refused = await send(`${API}/admin/refunds/${asked.id}/approve`, 'POST', operations, decision);
  check('answer to Operations, who may not approve', refused.status, 403);
  await call(`${API}/admin/refunds/${asked.id}/approve`, 'POST', admin, decision);
  await call(`${API}/admin/refunds/${asked.id}/buyer-refunded`, 'POST', finance, { paymentReference: RUN });
  await credit(known.lines[0]!.id, '2.88');
  check('status of the refund', (await refundOf(asked.id)).status, 'CLOSED');
  check(
    'profit, as the provider credited all of it',
    profitOf(await final(twice.id)),
    '0.00 earned - 11.52 cost + 11.52 credit = 0.00 FINAL',
  );

  step('9. Refund after a few days of use (Shopee)');
  const [used] = await soldBy(shopee.number) as { orderNo?: string }[];
  await control('_orders/status', { orderNo: used!.orderNo, status: 'activated' });
  await control('_shopee/refund', { orderId: shopee.number, state: 'refunded', amount: PRICE });
  const gone = await until('refund', () => read(shopee.id), (order) => statuses(order)[0] === 'REFUNDED');
  const back = await until(
    'usage',
    () => refundOf(gone.refunds[0]!.id),
    ({ lines }) => lines[0]!.usage.checkedAt !== null,
  );
  check('usage, as the provider says', back.lines[0]!.usage.atRequest, 'USED');
  await credit(back.lines[0]!.id, '0');
  const lost = await until('profit', () => read(shopee.id), (order) => codesOf(order).length === 1);
  check('buyer got back, and the provider credited', [lost.finance!.buyerRefundMyr, lost.finance!.providerCreditMyr], [PRICE, '0.00']);
  check('profit waits for the figure of Shopee', codesOf(lost), ['SETTLEMENT_STALE']);

  step('10. Refund of 1 of 3 eSIMs (Lazada)');
  await control('_lazada/refund', { orderId: lazada.number, state: 'refunded', quantity: 1, amount: PRICE });
  const part = await until('refund', () => read(lazada.id), (order) => statuses(order).includes('REFUNDED'));
  check('units', statuses(part).sort(), ['DELIVERED', 'DELIVERED', 'REFUNDED']);
  check('QR codes that the buyer still sees', (await pageOf(lazada.id)).filter((each) => each.qrCode).length, 2);

  step('11. Profit after a refund on a marketplace (orders of the past, from the seed)');
  console.log('  A figure counts 14 days after a refund, and for Lazada once it was the same for 24 hours.');
  console.log('  Nobody can wait for that here, so the seed has orders that are old enough.');
  const sample = async (orderNumber: string) => {
    const order = await find(orderNumber);
    if (!order) throw new WrongResult(`No order ${orderNumber}: seed an empty database with SEED_SAMPLE_ORDERS=true`);
    return order;
  };
  check(
    'Shopee, refunded 24 days before the seed',
    profitOf(await final((await sample('SAMPLESHP2')).id, 150)),
    '-1.73 earned - 11.52 cost + 11.52 credit = -1.73 FINAL',
  );
  check(
    'Lazada, 1 of 3 refunded',
    profitOf(await final((await sample('300000000000004')).id, 150)),
    '30.00 earned - 35.28 cost + 11.76 credit = 6.48 FINAL',
  );
  const young = await sample('SAMPLESHP3');
  // Its refund came 6 days after the order.
  if (Date.now() < Date.parse(young.orderedAt) + 20 * 24 * 3600_000) {
    check('Shopee, refunded less than 14 days ago', young.finance?.state, 'ESTIMATED');
  }

  step('12. Prices');
  const price = async () => {
    const query = new URLSearchParams({ channel: 'SHOPEE', search: CHINA });
    const { items } = await call<{ items: PriceRow[] }>(`${API}/admin/prices?${query}`, 'GET', admin);
    return items.find(({ productCode }) => productCode === CHINA)!;
  };
  const before = await price();
  const set = (overrideMyr: string | null) =>
    send(`${API}/admin/prices`, 'PUT', operations, {
      channel: 'SHOPEE',
      changes: [{ productId: before.productId, overrideMyr }],
    });
  const tooHigh = await set('400.00');
  check('answer to a price of MYR 400.00 on Shopee', tooHigh.status, 409);
  console.log(`      ${(tooHigh.body as { message: string }).message}`);
  check('price after that', (await price()).priceMyr, before.priceMyr);
  const atShopee = async () =>
    (await call<{ prices: Record<string, string> }>(`${MOCKS}/_shopee`)).prices;
  const pushed = (value: string) =>
    until('price at Shopee', atShopee, (prices) => Object.values(prices).some((each) => Number(each) === Number(value)));
  check('answer to a price of MYR 18.88', (await set('18.88')).status, 200);
  await pushed('18.88');
  console.log('  ok  Shopee has the new price');
  check('answer to the old price', (await set(before.overrideMyr)).status, 200);
  await until('old price at Shopee', price, ({ push }) => push?.status === 'SYNCED' && push.lastAcceptedMyr === before.priceMyr);
  console.log('  ok  Shopee has the old price again');
}

const startedAt = Date.now();
try {
  await main();
  console.log(`\nAll as expected, in ${Math.round((Date.now() - startedAt) / 1000)} s.`);
} catch (error) {
  console.error(`\nWRONG: ${error instanceof WrongResult ? error.message : (error as Error).stack}`);
  process.exitCode = 1;
}
