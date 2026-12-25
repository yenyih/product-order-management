import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { verifyProvider } from '@esim/domain/signature';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Mocks, type MockOptions, startMocks } from './main.js';

const ACCOUNT = 'CHANNEL_001';
const SECRET = 'mock-secret';
const SUCCESS = '{"code":"0000","msg":"success"}';
/** Card type K7 supports termination; the other product doesn't. */
const K7 = 'A-0047-ES-AU-MQ-T-K7-3D/60D-5GB';
const DAY_PASS = 'A-0136-ES-AU-ab2-D-13D/60D-1GB';

interface Event {
  sign: string;
  code: string;
  timestamp: string;
  data: {
    eventType: number;
    idempotencyKey?: string;
    orderInfo?: Record<string, string>;
    data?: Record<string, unknown>[];
  };
}

let mocks: Mocks;
let token: string;
let receiver: Server;
let received: Event[];
/** Replies the receiver gives before it starts to accept. */
let replies: string[];
/** Runs as each event arrives, before the receiver replies. */
let onEvent: () => unknown;

async function start(options: Partial<MockOptions> = {}) {
  await mocks?.close();
  mocks = await startMocks({
    accountId: ACCOUNT,
    secret: SECRET,
    webhookUrl: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`,
    webhookDelayMs: 10,
    webhookRetryMs: 10,
    eventRetryDelaysMs: [10, 10, 10],
    ...options,
  });
  token = (await post('oauth/token', { accountId: ACCOUNT, secret: SECRET }, '')).data.accessToken;
}

/* eslint-disable @typescript-eslint/no-explicit-any -- replies are checked by the assertions */
async function post(path: string, body: object, bearer = token): Promise<any> {
  const response = await fetch(`${mocks.url}/openapi/${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}` },
    body: JSON.stringify(body),
  });
  return response.json();
}

const api = (path: string, body: object = {}) => post(`eSIMApi/v2/${path}`, body);

async function control(path: string, body: object = {}) {
  const response = await fetch(`${mocks.url}/${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
}

const create = (idempotencyKey: string, productCode = K7) =>
  api('order/create', { productCode, channelOrderNo: `SHP-${idempotencyKey}`, idempotencyKey });
const findOrder = async (channelOrderNo: string) =>
  (await api('order/orders', { channelOrderNo })).data.list[0];
const eventsSoon = (count: number) => vi.waitFor(() => expect(received).toHaveLength(count));
/** Creates an order and waits until its eSIM was issued. */
async function issued(key: string, productCode = K7) {
  const { orderNo } = (await create(key, productCode)).data;
  await vi.waitFor(async () => expect((await findOrder(`SHP-${key}`)).qrCode).toBeTruthy());
  return { orderNo: orderNo as string, ...(await findOrder(`SHP-${key}`)) };
}

beforeEach(async () => {
  received = [];
  replies = [];
  onEvent = () => {};
  receiver = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    received.push(JSON.parse(body) as Event);
    await onEvent();
    response.end(replies.shift() ?? SUCCESS);
  }).listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  await start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await mocks.close();
  receiver.closeAllConnections();
  receiver.close();
});

describe('tokens', () => {
  it('refuses wrong credentials, unknown tokens and expired ones', async () => {
    const wrong = await post('oauth/token', { accountId: ACCOUNT, secret: 'no' }, '');
    expect(wrong).toMatchObject({ code: '2001' });
    expect(await post('eSIMApi/v2/account/balance', {}, 'nope')).toMatchObject({ code: '2004' });
    await start({ tokenTtlSeconds: 0 });
    expect(await api('account/balance')).toMatchObject({ code: '2003' });
  });
});

describe('unknown paths', () => {
  it.each(['eSIMApi/v2/nothing', 'constructor'])('get 404 for %s', async (path) => {
    const response = await fetch(`${mocks.url}/openapi/${path}`, { method: 'POST' });
    expect(response.status).toBe(404);
  });
});

describe('products', () => {
  it('pages through the whole catalogue', async () => {
    const first = await api('products/list', { pageNum: 1, pageSize: 100 });
    const last = await api('products/list', { pageNum: 6, pageSize: 100 });
    expect(first).toMatchObject({ code: '0000', data: { total: 570 } });
    expect([first.data.list.length, last.data.list.length]).toEqual([100, 70]);
    expect(await api('products/list', { pageNum: 1, pageSize: 101 })).toMatchObject({
      code: '1004',
    });
  });
});

describe('orders', () => {
  it('sells one eSIM per idempotency key', async () => {
    const [first, again] = [await create('a'), await create('a')];
    expect(first).toMatchObject({ code: '0000', msg: 'success', subCode: '' });
    expect(again.data).toEqual(first.data);
    expect(await create('a', DAY_PASS)).toMatchObject({ code: '1003' });
    const renamed = { productCode: K7, channelOrderNo: 'SHP-other', idempotencyKey: 'a' };
    expect(await api('order/create', renamed)).toMatchObject({ code: '1003' });
    expect((await api('order/orders', { channelOrderNo: 'SHP-a' })).data.list).toHaveLength(1);
  });

  it('refuses unknown products, missing fields and an empty lookup', async () => {
    expect(await create('a', 'NOPE')).toMatchObject({ code: '5000', subCode: '4001' });
    expect(await api('order/create', { productCode: K7 })).toMatchObject({ code: '1003' });
    expect(await api('order/orders')).toMatchObject({ code: '5000', subCode: '5032' });
    expect(await findOrder('SHP-none')).toBeUndefined();
  });

  it('takes the price from the balance, and refuses once it is too low', async () => {
    await start({ balanceUsd: '5' });
    expect(await create('a')).toMatchObject({ code: '0000' });
    expect(await create('b')).toMatchObject({ code: '5000', subCode: '4010' });
    expect((await api('account/balance')).data.accountList[0].balance).toBe('0.36');
  });

  it('issues obviously fake, correctly shaped and unique eSIMs', async () => {
    const [one, two] = [await issued('a'), await issued('b')];
    for (const order of [one, two]) {
      expect(order.cardInfo.iccid).toMatch(/^8999\d{15}$/);
      expect(order.qrCode).toMatch(/^LPA:1\$rsp\.mock\.invalid\$[0-9A-F]{32}$/);
    }
    expect(one.cardInfo.iccid).not.toBe(two.cardInfo.iccid);
    expect(one.qrCode).not.toBe(two.qrCode);
    await control('_reset');
    await start();
    expect((await issued('a')).cardInfo.iccid).not.toBe(one.cardInfo.iccid);
  });
});

describe('webhooks', () => {
  it('sends a signed event once the eSIM is issued', async () => {
    const { data } = await create('a');
    await eventsSoon(1);
    const [event] = received;
    expect(verifyProvider(event!, SECRET)).toBe(true);
    expect(event).toMatchObject({
      code: '0000',
      data: {
        eventType: 1,
        idempotencyKey: 'a',
        orderInfo: { orderNo: data.orderNo, channelOrderNo: 'SHP-a', orderType: 'MULTIPLEMONTHS_AUTO' },
      },
    });
  });

  it('retries until it gets the exact success body', async () => {
    replies = ['{"code":"0000"}', '{"code":"5000","msg":"success"}', 'ok'];
    await create('a');
    await eventsSoon(4);
    await sleep(60);
    expect(received).toHaveLength(4);
  });

  it.each([
    ['duplicate_webhook', 2],
    ['no_webhook', 0],
  ])('with %s sends %i events', async (behaviour, count) => {
    await control('_scenario', { target: 'create', behaviour });
    await issued('a');
    await sleep(60);
    expect(received).toHaveLength(count);
    if (count === 2) expect(received[1]!.data).toEqual(received[0]!.data);
  });

  it('tells how each webhook was answered', async () => {
    replies = ['no'];
    await control('_scenario', { target: 'create', behaviour: 'duplicate_webhook' });
    await issued('a');
    await eventsSoon(3);
    const { channelOrderNo } = received[0]!.data.orderInfo!;
    await vi.waitFor(async () =>
      expect(await (await fetch(`${mocks.url}/_webhooks`)).json()).toEqual(
        [false, true, true].map((isTaken) => ({ channelOrderNo, status: 200, isTaken })),
      ),
    );
    await control('_reset');
    expect(await (await fetch(`${mocks.url}/_webhooks`)).json()).toEqual([]);
  });

  it('sends the webhook of an issued order again when told to', async () => {
    await issued('a');
    await eventsSoon(1);
    const { channelOrderNo } = received[0]!.data.orderInfo!;
    await control('_webhooks/repeat', { channelOrderNo });
    await eventsSoon(2);
    expect(received[1]!.data).toEqual(received[0]!.data);
    const unknown = await fetch(`${mocks.url}/_webhooks/repeat`, { method: 'POST', body: '{}' });
    expect(unknown.status).toBe(400);
  });

  it('with webhook_before_response, delivers before it replies', async () => {
    await control('_scenario', { target: 'create', behaviour: 'webhook_before_response' });
    await create('a');
    expect(received).toHaveLength(1);
  });

  /**
   * Moves the clock on at every look at it, so two pushes can't share a timestamp. Moving it as
   * events arrive is not enough: a retry can be signed while the repeat is still on its way.
   */
  const tickOnRead = () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 2000));
  };
  const expectFreshlySigned = (events: Event[]) => {
    expect(new Set(events.map((event) => event.timestamp)).size).toBe(events.length);
    expect(new Set(events.map((event) => event.sign)).size).toBe(events.length);
    expect(events.every((event) => verifyProvider(event, SECRET))).toBe(true);
    events.forEach((event) => expect(event.data).toEqual(events[0]!.data));
  };

  it('stamps and signs every retry and repeat anew', async () => {
    tickOnRead();
    replies = ['no'];
    await control('_scenario', { target: 'create', behaviour: 'duplicate_webhook' });
    const { orderNo } = await issued('a');
    await eventsSoon(3);
    expectFreshlySigned(received);

    received = [];
    replies = ['no', 'no'];
    await control('_orders/status', { orderNo, status: 'installed' });
    await eventsSoon(3);
    expectFreshlySigned(received);
  });

  it('drops the second push of a duplicate when reset during the first', async () => {
    onEvent = () => (received.length === 1 ? control('_reset') : undefined);
    await control('_scenario', { target: 'create', behaviour: 'duplicate_webhook' });
    await create('a');
    await eventsSoon(1);
    await sleep(80);
    expect(received).toHaveLength(1);
  });

  it.each(['5044', '4010'])('with issue_fail:%s accepts the order, then reports it', async (code) => {
    await control('_scenario', { target: 'create', behaviour: `issue_fail:${code}` });
    const created = await create('a');
    expect(created).toMatchObject({ code: '0000' });
    await eventsSoon(1);
    const [event] = received;
    expect(verifyProvider(event!, SECRET)).toBe(true);
    expect(event).toMatchObject({
      code,
      data: {
        eventType: 1,
        idempotencyKey: 'a',
        orderInfo: { orderNo: created.data.orderNo, channelOrderNo: 'SHP-a' },
      },
    });
    expect(event!.data.orderInfo).not.toHaveProperty('iccid');
    expect(event!.data.orderInfo).not.toHaveProperty('qrCode');

    const found = await findOrder('SHP-a');
    expect(found).toMatchObject({ orderNo: created.data.orderNo, profileStatus: 'failed' });
    expect(found).not.toHaveProperty('qrCode');
    expect(found).not.toHaveProperty('cardInfo');
    const { orderNo } = created.data;
    expect((await control('_orders/status', { orderNo, status: 'installed' })).status).toBe(400);
    // Nothing was sold, so nothing is charged.
    expect((await api('account/balance')).data.accountList[0].balance).toBe('100000.00');
  });

  it('sends nothing more after a reset', async () => {
    await start({ webhookDelayMs: 40 });
    await create('a');
    await control('_reset');
    await sleep(80);
    expect(received).toEqual([]);
  });
});

describe('status changes', () => {
  const change = (orderNo: string, status: string) =>
    control('_orders/status', { orderNo, status });

  it('installs, activates and uses up an order, with events of type 4 and 5', async () => {
    const { orderNo, cardInfo } = await issued('a');
    const { iccid } = cardInfo;
    await eventsSoon(1);
    received = [];

    await change(orderNo, 'installed');
    await eventsSoon(1);
    expect(received[0]!.data).toMatchObject({
      eventType: 4,
      data: [{ iccid, state: 'Installed', iccidOrderList: [orderNo] }],
    });
    await change(orderNo, 'activated');
    await eventsSoon(3);
    await change(orderNo, 'used_up');
    await eventsSoon(4);

    const sent = received.map(({ data }) => [data.eventType, data.data![0]!.orderStatus]);
    expect(sent.slice(1)).toEqual(
      expect.arrayContaining([
        [4, undefined],
        [5, 'INUSE'],
        [5, 'USED'],
      ]),
    );
    expect(received.every((event) => verifyProvider(event, SECRET))).toBe(true);
    expect(await findOrder('SHP-a')).toMatchObject({ orderStatus: 'USED' });
    const profile = await api('iccid/profile', { iccid });
    expect(profile.data).toMatchObject({ iccid, state: 'Enabled', installCount: '1' });
  });

  it('gives an event up after 4 pushes', async () => {
    const { orderNo } = await issued('a');
    await eventsSoon(1);
    replies = Array<string>(10).fill('no');
    await change(orderNo, 'installed');
    await eventsSoon(5);
    await sleep(60);
    expect(received).toHaveLength(5);
  });

  it('refuses an unknown order or status', async () => {
    expect((await change('NOPE', 'installed')).status).toBe(400);
    const { orderNo } = await issued('a');
    expect((await change(orderNo, 'exploded')).status).toBe(400);
  });
});

describe('usage and termination', () => {
  const usage = (orderNo: string) => api('order/usage', { orderNo });
  const terminate = (orderNo: string, iccid: string) => api('order/terminate', { orderNo, iccid });

  it('reports usage in MB, without totals for a day pass', async () => {
    const data = await issued('a');
    const pass = await issued('b', DAY_PASS);
    expect((await usage(data.orderNo)).data).toMatchObject({
      dataTotal: '5120',
      dataUsage: '0',
      dataResidual: '5120',
    });
    await control('_orders/status', { orderNo: pass.orderNo, status: 'activated' });
    const reported = (await usage(pass.orderNo)).data;
    expect(reported.dataUsage).toBe('100');
    expect(reported).not.toHaveProperty('dataTotal');
    expect(await usage('NOPE')).toMatchObject({ code: '5000', subCode: '5002' });
  });

  it('terminates only a K7 order that is in use or used', async () => {
    const k7 = await issued('a');
    const other = await issued('b', DAY_PASS);
    const { iccid } = k7.cardInfo;
    expect(await terminate(k7.orderNo, iccid)).toMatchObject({ subCode: '5003' });
    expect(await terminate(k7.orderNo, other.cardInfo.iccid)).toMatchObject({ subCode: '5001' });
    expect(await terminate(other.orderNo, other.cardInfo.iccid)).toMatchObject({ subCode: '6001' });
    await control('_orders/status', { orderNo: k7.orderNo, status: 'activated' });
    expect(await terminate(k7.orderNo, iccid)).toMatchObject({ code: '0000' });
    expect(await findOrder('SHP-a')).toMatchObject({ orderStatus: 'TERMINATION' });
  });
});

describe('scenarios', () => {
  const set = (body: object) => control('_scenario', body);

  it('apply to the next count calls of their target, in the order set', async () => {
    await set({ target: 'create', behaviour: 'fail:4010', count: 2 });
    await set({ target: 'create', behaviour: 'rate_limited' });
    await set({ target: 'create', behaviour: 'fail:2000' });
    expect(await api('account/balance')).toMatchObject({ code: '0000' });
    expect(await create('a')).toMatchObject({ code: '5000', subCode: '4010' });
    expect(await create('a')).toMatchObject({ code: '5000', subCode: '4010' });
    expect(await create('a')).toMatchObject({ code: '0429' });
    expect(await create('a')).toMatchObject({ code: '2000' });
    expect(await create('a')).toMatchObject({ code: '0000' });
  });

  it('token_expired refuses the token from then on', async () => {
    await set({ target: 'balance', behaviour: 'token_expired' });
    expect(await api('account/balance')).toMatchObject({ code: '2003' });
    expect(await api('account/balance')).toMatchObject({ code: '2003' });
  });

  it('timeout_after_accept creates the order and never replies', async () => {
    await set({ target: 'create', behaviour: 'timeout_after_accept' });
    const waiting = fetch(`${mocks.url}/openapi/eSIMApi/v2/order/create`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ productCode: K7, channelOrderNo: 'SHP-a', idempotencyKey: 'a' }),
      signal: AbortSignal.timeout(200),
    });
    await expect(waiting).rejects.toThrow();
    expect(await findOrder('SHP-a')).toBeDefined();
  });

  it('are cleared by a reset, with the orders', async () => {
    await create('a');
    await set({ target: 'create', behaviour: 'fail:4010' });
    await control('_reset');
    await start();
    expect(await findOrder('SHP-a')).toBeUndefined();
    expect(await create('b')).toMatchObject({ code: '0000' });
  });

  it.each([
    { target: 'nothing', behaviour: 'success' },
    { target: 'create', behaviour: 'explode' },
    { target: 'usage', behaviour: 'no_webhook' },
    { target: 'usage', behaviour: 'issue_fail:5044' },
    { target: 'create', behaviour: 'issue_fail:0000' },
    { target: 'create', behaviour: 'success', count: 0 },
  ])('refuses %o', async (body) => {
    expect((await set(body)).status).toBe(400);
  });
});
