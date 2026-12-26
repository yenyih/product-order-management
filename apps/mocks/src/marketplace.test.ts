import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Mocks, startMocks } from './main.js';

const SKU = 'SHP-A-0047-ES-AU-MQ-T-K7-3D/60D-5GB';
const REFRESH_TOKEN = 'first-refresh-token';

let mocks: Mocks;
let receiver: Server;
let received: { body: string; authorization?: string }[];
/** The status codes the receiver answers with before it accepts. */
let refusals: number[];

const sha = (key: string, base: string) => createHmac('sha256', key).update(base).digest('hex');
const seconds = () => Math.floor(Date.now() / 1000);
const pushUrl = () => `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;

beforeEach(async () => {
  received = [];
  refusals = [];
  receiver = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    received.push({ body, authorization: request.headers.authorization });
    response.writeHead(refusals.shift() ?? 200).end();
  }).listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  mocks = await startMocks({
    accountId: 'A',
    secret: 'S',
    shopee: {
      partnerId: '77',
      partnerKey: 'key',
      shopId: '55',
      refreshToken: REFRESH_TOKEN,
      pushUrl: pushUrl(),
      pushRetryDelaysMs: [10, 10],
    },
    lazada: {
      appKey: '88',
      appSecret: 'secret',
      refreshToken: REFRESH_TOKEN,
      pushUrl: pushUrl(),
      pushRetryDelaysMs: [10, 10],
    },
  });
});

afterEach(async () => {
  await mocks.close();
  receiver.closeAllConnections();
  receiver.close();
});

/* eslint-disable @typescript-eslint/no-explicit-any -- replies are checked by the assertions */
async function control(path: string, body?: object): Promise<any> {
  const response = await fetch(`${mocks.url}/${path}`, {
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
  });
  return response.json();
}

/** Signs as Shopee documents it, on its own, so that client and mock can't share a mistake. */
async function shopee(
  name: string,
  { params = {}, token, at = seconds(), key = 'key', body }: {
    params?: Record<string, string>;
    token?: string;
    at?: number;
    key?: string;
    body?: object;
  } = {},
): Promise<any> {
  const path = `/api/v2/${name}`;
  const sign = sha(key, `77${path}${at}${token ? `${token}55` : ''}`);
  const query = new URLSearchParams({
    ...params,
    partner_id: '77',
    timestamp: String(at),
    ...(token && { access_token: token, shop_id: '55' }),
    sign,
  });
  const response = await fetch(`${mocks.url}/shopee${path}?${query}`, {
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
  });
  return response.json();
}
const refresh = (refresh_token: string) =>
  shopee('auth/access_token/get', { body: { refresh_token, partner_id: 77, shop_id: 55 } });

describe('Shopee mock', () => {
  const create = async () =>
    (await control('_shopee/create', { items: [{ sku: SKU }] })).id as string;
  const detail = (id: string, options: object) =>
    shopee('order/get_order_detail', { params: { order_sn_list: id }, ...options });

  it('checks the signature, its age and the token', async () => {
    const id = await create();
    const { access_token: token } = await refresh(REFRESH_TOKEN);
    expect((await detail(id, { token })).response.order_list).toHaveLength(1);
    expect((await detail(id, { token, key: 'other' })).error).toBe('error_sign');
    expect((await detail(id, { token, at: seconds() - 400 })).error).toBe('error_param');
    expect((await detail(id, { token: 'made-up' })).error).toBe('invalid_acceess_token');
  });

  it('takes each refresh token once, until a reset', async () => {
    const { refresh_token: second } = await refresh(REFRESH_TOKEN);
    expect((await refresh(REFRESH_TOKEN)).error).toBe('error_auth');
    expect((await refresh(second)).access_token).toBeTruthy();
    expect((await refresh(second)).error).toBe('error_auth');
    await control('_reset', {});
    expect((await refresh(REFRESH_TOKEN)).access_token).toBeTruthy();
  });

  it('signs its pushes, and repeats one until it is taken', async () => {
    refusals = [500, 404];
    const id = await create();
    await vi.waitFor(() => expect(received).toHaveLength(3));
    const [push] = received;
    expect(JSON.parse(push!.body)).toMatchObject({ code: 3, shop_id: 55, data: { ordersn: id } });
    expect(push!.authorization).toBe(sha('key', `${pushUrl()}|${push!.body}`));
    expect(new Set(received.map(({ body }) => body)).size).toBe(1);
  });

  it('can lose or repeat a push', async () => {
    await control('_scenario', { target: 'shopee.push', behaviour: 'no_webhook' });
    await control('_scenario', { target: 'shopee.push', behaviour: 'duplicate_webhook' });
    await create();
    const second = await create();
    await vi.waitFor(() => expect(received).toHaveLength(2));
    received.forEach(({ body }) => expect(body).toContain(second));
  });

  it('takes refunds out of what it pays, once they are posted', async () => {
    const id = (await control('_shopee/create', { items: [{ sku: SKU, price: '20.00' }] })).id as string;
    const { access_token: token } = await refresh(REFRESH_TOKEN);
    const paid = async () => {
      const reply = await shopee('payment/get_escrow_detail', { params: { order_sn: id }, token });
      return reply.response.order_income.escrow_amount;
    };
    expect(await paid()).toBe(18);
    await control('_shopee/settlement', { id, postsRefunds: false });
    const { id: refundId } = await control('_shopee/refund', { orderId: id, amount: '5.00' });
    expect(await paid()).toBe(18);
    await control('_shopee/settlement', { id, postsRefunds: true });
    // It isn't paid yet.
    expect(await paid()).toBe(18);
    await control('_shopee/refund', { id: refundId, state: 'refunded' });
    expect(await paid()).toBe(13);
    await control('_shopee/settlement', { id, amount: '-1.25' });
    expect(await paid()).toBe(-1.25);
    expect((await control('_shopee/settlement', { id: 'unknown' })).error).toBe('unknown order');
  });

  it('refuses scenarios and orders that make no sense', async () => {
    const bad = { target: 'shopee.push', behaviour: 'fail' };
    expect((await control('_scenario', bad)).error).toContain('behaviour');
    expect((await control('_scenario', { ...bad, target: 'shopee.nothing' })).error).toContain('target');
    expect((await control('_shopee/create', { items: [{ sku: 'unknown' }] })).error).toBeTruthy();
    expect((await control('_shopee/change', { id: 'unknown' })).error).toBe('unknown order');
  });
});

describe('Lazada mock', () => {
  async function lazada(
    name: string,
    params: Record<string, string>,
    { secret = 'secret', at = Date.now() } = {},
  ): Promise<any> {
    const all: Record<string, string> = {
      ...params,
      app_key: '88',
      sign_method: 'sha256',
      timestamp: String(at),
    };
    const base = name + Object.keys(all).sort().map((key) => key + all[key]).join('');
    const query = new URLSearchParams({ ...all, sign: sha(secret, base).toUpperCase() });
    return (await fetch(`${mocks.url}/lazada/rest${name}?${query}`)).json();
  }
  const refreshLazada = (refresh_token: string) => lazada('/auth/token/refresh', { refresh_token });
  const create = async (quantity = 1) =>
    (await control('_lazada/create', { items: [{ sku: SKU.replace('SHP', 'LZD'), quantity }] }))
      .id as string;

  it('checks the signature, its age and the token', async () => {
    const order_id = await create(2);
    const { access_token } = await refreshLazada(REFRESH_TOKEN);
    const params = { order_id, access_token };
    expect((await lazada('/order/items/get', params)).data).toHaveLength(2);
    expect((await lazada('/order/get', params, { secret: 'x' })).code).toBe('IncompleteSignature');
    expect((await lazada('/order/get', params, { at: 1 })).code).toBe('IllegalTimestamp');
    expect((await lazada('/order/get', { order_id, access_token: 'x' })).code).toBe(
      'IllegalAccessToken',
    );
  });

  it('lists a transaction for each refund, or one for the whole order', async () => {
    const order_id = await create(2);
    const { access_token } = await refreshLazada(REFRESH_TOKEN);
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const list = async (day = today) => {
      const params = { trade_order_id: order_id, start_time: day, end_time: day, limit: '500', offset: '0' };
      const { data } = await lazada('/finance/transaction/details/get', { ...params, access_token });
      return data.map((each: any) => [each.fee_name, each.amount, each.orderItem_no !== '']);
    };
    expect(await list()).toHaveLength(4);
    expect(await list('2020-01-01')).toEqual([]);
    await control('_lazada/refund', { orderId: order_id, state: 'refunded', amount: '3.00' });
    expect((await list()).slice(4)).toEqual([['Reversal Item Price', '-3.00', true]]);
    await control('_lazada/settlement', { id: order_id, amount: '12.34' });
    expect(await list()).toEqual([['Order Total', '12.34', false]]);
  });

  it('takes each refresh token once', async () => {
    expect((await refreshLazada(REFRESH_TOKEN)).code).toBe('0');
    expect((await refreshLazada(REFRESH_TOKEN)).code).toBe('IllegalRefreshToken');
  });

  it('signs its pushes, and repeats one until it is taken', async () => {
    refusals = [500];
    const id = await create();
    await vi.waitFor(() => expect(received).toHaveLength(2));
    const [push] = received;
    expect(JSON.parse(push!.body)).toMatchObject({ message_type: 0, data: { trade_order_id: id } });
    expect(push!.authorization).toBe(sha('secret', `88${push!.body}`));
  });
});
