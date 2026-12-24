import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Clock } from '../src/clock.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { ProviderClient } from '../src/provider/provider.client.js';
import { TokenStore } from '../src/provider/token.store.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { startTestWorker } from './helpers/worker.js';

const K7 = 'A-0047-ES-AU-MQ-T-K7-3D/60D-5GB';
const DAY_PASS = 'A-0136-ES-AU-ab2-D-13D/60D-1GB';

let testApp: TestApp;
let db: PrismaService;

beforeAll(async () => {
  testApp = await startTestApp();
  db = testApp.db;
});

afterAll(async () => {
  await testApp?.close();
});

beforeEach(async () => {
  await db.$executeRaw`TRUNCATE "IntegrationToken"`;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A client with nothing cached, as after a restart. */
const newClient = () => new ProviderClient(new TokenStore(db), new Clock());
/** Never reached. */
const LATER = Infinity;
const order = (key: string, productCode = K7) => ({
  productCode,
  channelOrderNo: `SHP-${key}`,
  idempotencyKey: key,
});
const storedToken = () => db.integrationToken.findUniqueOrThrow({ where: { source: 'PROVIDER' } });

interface Call {
  path: string;
  authorization?: string;
  body: Record<string, unknown>;
}

/** A provider that replies whatever a test says, for what the mock can't do. */
async function startStub() {
  const calls: Call[] = [];
  let tokens = 0;
  let reply: (
    call: Call,
  ) => { status?: number; headers?: Record<string, string>; body?: unknown } | 'hang' | 'drop' =
    () => ({});
  const server: Server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const call = {
      path: request.url!.replace('/openapi/', ''),
      authorization: request.headers.authorization,
      // A followed redirect can come without one.
      body: JSON.parse(text || '{}') as Call['body'],
    };
    calls.push(call);
    const answer =
      call.path === 'oauth/token'
        ? { body: ok({ accessToken: `token-${++tokens}`, expires: 86400 }) }
        : reply(call);
    if (answer === 'hang') return;
    if (answer === 'drop') return request.socket.destroy();
    const { status = 200, headers, body } = answer;
    response.writeHead(status, headers).end(typeof body === 'string' ? body : JSON.stringify(body));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  vi.stubEnv('PROVIDER_BASE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}/openapi`);
  return {
    calls,
    paths: () => calls.map((call) => call.path),
    reply: (next: typeof reply) => (reply = next),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const ok = (data: unknown) => ({ code: '0000', msg: 'success', subCode: '', subMsg: '', data });
const refused = (code: string, subCode = '') => ({ code, msg: 'no', subCode, subMsg: '', data: {} });

describe('with a stub provider', () => {
  let stub: Awaited<ReturnType<typeof startStub>>;

  beforeEach(async () => {
    stub = await startStub();
  });

  afterEach(() => stub.close());

  const create = () => newClient().createOrder(order('a'), LATER);

  it('accepts an order with an orderNo', async () => {
    stub.reply(() => ({ body: ok({ orderNo: 'PV1' }) }));
    expect(await create()).toEqual({ kind: 'ACCEPTED', providerOrderNo: 'PV1' });
    expect(stub.calls[1]).toEqual({
      path: 'eSIMApi/v2/order/create',
      authorization: 'Bearer token-1',
      body: order('a'),
    });
  });

  it.each(['4001', '4009', '4010', '4013', '5013'])('fails on subCode %s', async (subCode) => {
    stub.reply(() => ({ body: refused('5000', subCode) }));
    expect(await create()).toEqual({ kind: 'FAILED', code: subCode });
  });

  it.each<[string, ReturnType<Parameters<typeof stub.reply>[0]>]>([
    ['still processing', { body: refused('5000', '5000') }],
    ['an unknown subCode', { body: refused('5000', '9999') }],
    ['no subCode', { body: refused('5000') }],
    ['2000', { body: refused('2000') }],
    ['0429', { body: refused('0429') }],
    ['an unknown code', { body: refused('1003') }],
    ['a refusal subCode under another code', { body: refused('2000', '4010') }],
    ['a refusal code that is not wrapped', { body: refused('4010') }],
    ['HTTP 500', { status: 500, body: refused('5000', '4010') }],
    ['HTTP 404', { status: 404, body: 'not found' }],
    ['a body that is not JSON', { body: '<html>' }],
    ['a body with no code', { body: { message: 'hello' } }],
    ['a body that is null', { body: 'null' }],
    ['success with no orderNo', { body: ok({}) }],
    ['success with no data', { body: { code: '0000' } }],
    ['a dropped connection', 'drop'],
  ])('retries on %s', async (_, answer) => {
    stub.reply(() => answer);
    expect(await create()).toEqual({ kind: 'RETRY', reason: expect.any(String) });
  });

  it.each([301, 302, 303, 307, 308])(
    'retries on a %d, and sends nothing to where it points',
    async (status) => {
      stub.reply((call) =>
        call.path === 'elsewhere'
          ? { body: ok({ orderNo: 'PV1' }) }
          : { status, headers: { Location: '/openapi/elsewhere' } },
      );
      expect(await create()).toEqual({ kind: 'RETRY', reason: `HTTP ${status}` });
      expect(stub.paths()).not.toContain('elsewhere');
    },
  );

  it('retries after the request timeout', async () => {
    vi.stubEnv('PROVIDER_TIMEOUT_MS', '100');
    stub.reply(() => 'hang');
    expect(await create()).toEqual({ kind: 'RETRY', reason: 'TimeoutError' });
  });

  it('retries when it cannot get a token', async () => {
    // Nothing listens on the stub's port any more.
    stub.close();
    expect(await create()).toEqual({ kind: 'RETRY', reason: 'ECONNREFUSED' });
  });

  it.each(['2003', '2004'])('on %s gets a new token and resends once', async (code) => {
    stub.reply(({ authorization }) => ({
      body: authorization === 'Bearer token-1' ? refused(code) : ok({ orderNo: 'PV1' }),
    }));
    expect(await create()).toEqual({ kind: 'ACCEPTED', providerOrderNo: 'PV1' });
    expect(stub.paths()).toEqual([
      'oauth/token',
      'eSIMApi/v2/order/create',
      'oauth/token',
      'eSIMApi/v2/order/create',
    ]);
    expect(stub.calls[3]!.body).toEqual(stub.calls[1]!.body);
    expect(stub.calls[3]!.authorization).toBe('Bearer token-2');
  });

  it.each([
    [401, '2003'],
    [500, '2004'],
  ])('on HTTP %i with %s gets a new token and resends once', async (status, code) => {
    stub.reply(({ authorization }) =>
      authorization === 'Bearer token-1'
        ? { status, body: refused(code) }
        : { body: ok({ orderNo: 'PV1' }) },
    );
    expect(await create()).toEqual({ kind: 'ACCEPTED', providerOrderNo: 'PV1' });
    expect(stub.calls).toHaveLength(4);
    expect(stub.calls[3]!.body).toEqual(stub.calls[1]!.body);
  });

  it('retries when a non-2xx reply refuses the new token too', async () => {
    stub.reply(() => ({ status: 401, body: refused('2003') }));
    expect(await create()).toEqual({ kind: 'RETRY', reason: 'code 2003' });
    expect(stub.calls).toHaveLength(4);
  });

  it('retries when the new token is refused too', async () => {
    stub.reply(() => ({ body: refused('2003') }));
    expect(await create()).toEqual({ kind: 'RETRY', reason: 'code 2003' });
    expect(stub.calls).toHaveLength(4);
  });

  it('asks for one token for ten calls at once, also when it was refused', async () => {
    stub.reply(({ authorization }) => ({
      body: authorization === 'Bearer token-2' ? refused('2003') : ok({ orderNo: 'PV1' }),
    }));
    const client = newClient();
    const ten = () =>
      Promise.all(Array.from({ length: 10 }, (_, index) => client.createOrder(order(`${index}`), LATER)));
    const tokenCalls = () => stub.paths().filter((path) => path === 'oauth/token').length;

    await ten();
    expect(tokenCalls()).toBe(1);
    stub.reply(({ authorization }) => ({
      body: authorization === 'Bearer token-1' ? refused('2003') : ok({ orderNo: 'PV1' }),
    }));
    expect(new Set((await ten()).map((result) => result.kind))).toEqual(new Set(['ACCEPTED']));
    expect(tokenCalls()).toBe(2);
  });

  it('sends no order after the deadline', async () => {
    stub.reply(() => ({ body: ok({ orderNo: 'PV1' }) }));
    expect(await newClient().createOrder(order('a'), performance.now() - 1)).toEqual({
      kind: 'RETRY',
      reason: 'too late to send',
    });
    expect(stub.paths().filter((path) => path.endsWith('order/create'))).toEqual([]);
  });

  it('does not send again with a new token after the deadline', async () => {
    let now = 0;
    const clock = new Clock();
    vi.spyOn(clock, 'monotonic').mockImplementation(() => now);
    stub.reply(() => {
      now = 1000;
      return { body: refused('2003') };
    });
    const client = new ProviderClient(new TokenStore(db), clock);
    expect(await client.createOrder(order('a'), 1000)).toEqual({
      kind: 'RETRY',
      reason: 'too late to send',
    });
    expect(stub.paths().filter((path) => path.endsWith('order/create'))).toHaveLength(1);
  });

  it('finds no order only when the provider says there is none', async () => {
    stub.reply(() => ({ body: ok({ list: [] }) }));
    expect(await newClient().findOrder('SHP-a')).toBeNull();
  });

  it.each([
    ['an error code', refused('2000')],
    ['a business error', refused('5000', '5032')],
    ['no list', ok({})],
    ['an order it cannot read', ok({ list: [{ channelOrderNo: 'SHP-a' }] })],
    ['only another order', ok({ list: [{ orderNo: 'PV1', channelOrderNo: 'SHP-b', orderStatus: 'INUSE' }] })],
  ])('throws from findOrder on %s', async (_, body) => {
    stub.reply(() => ({ body }));
    await expect(newClient().findOrder('SHP-a')).rejects.toThrow('order/orders');
  });

  const row = (index: number) => ({ productCode: `P-${index}` });
  const rows = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, index) => row(from + index));

  it.each<[string, (page: number) => unknown]>([
    ['ends early', (page) => ok({ total: 150, list: page === 1 ? rows(0, 100) : [] })],
    ['has more rows than total', () => ok({ total: 1, list: rows(0, 2) })],
    ['changes its total', (page) => ok({ total: 150 + page, list: rows(page * 100, page * 100 + 100) })],
    ['repeats a product on another page', () => ok({ total: 200, list: rows(0, 100) })],
    ['has no total', () => ok({ list: rows(0, 2) })],
    ['fails on a later page', (page) => (page === 1 ? ok({ total: 150, list: rows(0, 100) }) : refused('0429'))],
  ])('refuses a product list that %s', async (_, page) => {
    stub.reply(({ body }) => ({ body: page(body.pageNum as number) }));
    await expect(newClient().listProducts()).rejects.toThrow('products/list');
  });
});

describe('with the provider mock', () => {
  let mock: TestProviderMock;

  beforeEach(async () => {
    mock = await startTestProvider();
  });

  afterEach(() => mock.close());

  /** Creates an order and waits until its eSIM was issued. */
  const issued = async (client: ProviderClient, key: string, productCode = K7) => {
    expect(await client.createOrder(order(key, productCode), LATER)).toMatchObject({ kind: 'ACCEPTED' });
    return vi.waitFor(async () => {
      const found = await client.findOrder(`SHP-${key}`);
      expect(found?.iccid).toBeTruthy();
      return found!;
    });
  };

  it('leaves one order after a timeout and a retry with the same key', async () => {
    vi.stubEnv('PROVIDER_TIMEOUT_MS', '200');
    const client = newClient();
    await mock.scenario('create', 'timeout_after_accept');
    expect(await client.createOrder(order('a'), LATER)).toEqual({ kind: 'RETRY', reason: 'TimeoutError' });
    const retried = await client.createOrder(order('a'), LATER);
    expect(retried).toMatchObject({ kind: 'ACCEPTED' });
    expect(await mock.orders()).toMatchObject([{ channelOrderNo: 'SHP-a' }]);
  });

  it.each<[string, object]>([
    ['success', { kind: 'ACCEPTED' }],
    ['fail:4010', { kind: 'FAILED', code: '4010' }],
    ['fail:5000', { kind: 'RETRY' }],
    ['fail:2000', { kind: 'RETRY' }],
    ['rate_limited', { kind: 'RETRY', reason: 'code 0429' }],
    ['token_expired', { kind: 'ACCEPTED' }],
  ])('maps the scenario %s', async (behaviour, result) => {
    await mock.scenario('create', behaviour);
    expect(await newClient().createOrder(order('a'), LATER)).toMatchObject(result);
  });

  it('finds an order with its eSIM', async () => {
    const client = newClient();
    expect(await client.findOrder('SHP-a')).toBeNull();
    const found = await issued(client, 'a');
    expect(found).toMatchObject({
      channelOrderNo: 'SHP-a',
      productCode: K7,
      orderStatus: 'NOTACTIVE',
      profileStatus: 'nodownload',
      iccid: expect.stringMatching(/^\d{19}$/),
      qrCode: expect.stringMatching(/^LPA:1\$/),
      latestActivationTime: expect.any(String),
    });
    await mock.scenario('orders', 'fail:2000');
    await expect(client.findOrder('SHP-a')).rejects.toThrow('order/orders: code 2000');
  });

  it('lists all 570 products, 100 at a time', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    const { products, rejected } = await newClient().listProducts();
    expect(rejected).toEqual([]);
    expect(new Set(products.map((product) => product.productCode)).size).toBe(570);
    expect(products[0]!.netPriceUsd.toFixed()).toMatch(/^\d+(\.\d{1,2})?$/);
    const pages = log.mock.calls.filter(([message]) => String(message).includes('products/list'));
    expect(pages).toHaveLength(6);
  });

  it('reports usage, or why it cannot', async () => {
    const client = newClient();
    const { orderNo } = await issued(client, 'a');
    const pass = await issued(client, 'b', DAY_PASS);
    await mock.changeStatus(orderNo, 'activated');
    expect(await client.getUsage(orderNo)).toEqual({
      kind: 'OK',
      usedMb: '100',
      totalMb: '5120',
      remainingMb: '5020',
    });
    expect(await client.getUsage(pass.orderNo)).toEqual({ kind: 'OK', usedMb: '0' });
    expect(await client.getUsage('NOPE')).toEqual({ kind: 'NOT_FOUND' });
    await mock.scenario('usage', 'fail:5005');
    expect(await client.getUsage(orderNo)).toEqual({ kind: 'NOT_SUPPORTED' });
    await mock.scenario('usage', 'fail:4068');
    expect(await client.getUsage(orderNo)).toEqual({ kind: 'CALCULATING' });
    await mock.scenario('usage', 'fail:2000');
    await expect(client.getUsage(orderNo)).rejects.toThrow('order/usage');
  });

  it('gets the profile of an eSIM', async () => {
    const client = newClient();
    const { orderNo, iccid } = await issued(client, 'a');
    expect(await client.getProfile(iccid!)).toMatchObject({ iccid, state: 'Released' });
    await mock.changeStatus(orderNo, 'installed');
    expect(await client.getProfile(iccid!)).toMatchObject({
      state: 'Installed',
      installCount: '1',
      installTime: expect.any(String),
    });
    await expect(client.getProfile('1')).rejects.toThrow('iccid/profile: code 1003');
  });

  it('terminates, or says why it cannot', async () => {
    const client = newClient();
    const k7 = await issued(client, 'a');
    const pass = await issued(client, 'b', DAY_PASS);
    const terminate = (orderNo: string, iccid: string) => client.terminate(orderNo, iccid);
    expect(await terminate(k7.orderNo, k7.iccid!)).toEqual({ kind: 'NOT_ALLOWED' });
    expect(await terminate(k7.orderNo, pass.iccid!)).toEqual({ kind: 'MISMATCH' });
    expect(await terminate(pass.orderNo, pass.iccid!)).toEqual({ kind: 'NOT_SUPPORTED' });
    await mock.changeStatus(k7.orderNo, 'activated');
    expect(await terminate(k7.orderNo, k7.iccid!)).toEqual({ kind: 'TERMINATED' });
    await mock.scenario('terminate', 'fail:2000');
    await expect(terminate(k7.orderNo, k7.iccid!)).rejects.toThrow('order/terminate');
  });

  it('logs the method, code and time, and no secrets', async () => {
    const lines: string[] = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args) => {
        lines.push(args.map(String).join(' '));
      });
    }
    const client = newClient();
    const found = await issued(client, 'a');
    await mock.scenario('create', 'fail:4010');
    await client.createOrder(order('b'), LATER);
    const { accessTokenEncrypted } = await storedToken();
    // Reads back the token the mock issued, without asking for another.
    const accessToken = await new TokenStore(db).accessToken(() =>
      Promise.reject(new Error('the stored token should do')),
    );
    expect(accessToken).toMatch(/^[0-9a-f]{32}$/);

    expect(lines).toContainEqual(expect.stringMatching(/^order\/create code 0000 \d+ ms$/));
    expect(lines).toContainEqual(expect.stringMatching(/^order\/create code 5000 subCode 4010 \d+ ms$/));
    expect(lines.every((line) => /^[\w/]+ [\w ]+ \d+ ms$/.test(line))).toBe(true);
    const secrets = [process.env.PROVIDER_SECRET!, found.qrCode!, accessToken, accessTokenEncrypted];
    for (const secret of secrets) {
      expect(lines.join('\n')).not.toContain(secret);
    }
  });
});

describe('TokenStore', () => {
  let mock: TestProviderMock;

  beforeEach(async () => {
    mock = await startTestProvider();
  });

  afterEach(() => mock.close());

  const issuedTokens = async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    await newClient().findOrder('SHP-a');
    const calls = log.mock.calls.filter(([message]) => String(message).startsWith('oauth/token'));
    log.mockRestore();
    return calls.length;
  };

  it('stores the token encrypted and uses it again after a restart', async () => {
    expect(await issuedTokens()).toBe(1);
    const first = await storedToken();
    expect(first.accessTokenEncrypted).toMatch(/^[\w+/=]+\.[\w+/=]+\.[\w+/=]+$/);
    expect(first.expiresAt.getTime() - Date.now()).toBeGreaterThan(86_000_000);
    expect(await issuedTokens()).toBe(0);
  });

  it('uses a new nonce each time', async () => {
    const store = new TokenStore(db);
    const request = async () => ({ accessToken: 'same', expiresAt: new Date(0) });
    await store.accessToken(request);
    const first = await storedToken();
    await store.accessToken(request);
    expect((await storedToken()).accessTokenEncrypted).not.toBe(first.accessTokenEncrypted);
    expect(first.accessTokenEncrypted).not.toContain(Buffer.from('same').toString('base64'));
  });

  it.each([
    ['is damaged', 'not a token'],
    ['was changed', 'AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA==.AAAA'],
    ['has a short tag', 'AAAAAAAAAAAAAAAA.AAAA.AAAA'],
  ])('gets a new token when the stored one %s', async (_, accessTokenEncrypted) => {
    await issuedTokens();
    await db.integrationToken.update({ where: { source: 'PROVIDER' }, data: { accessTokenEncrypted } });
    expect(await issuedTokens()).toBe(1);
  });

  it('gets a new token when the key has changed', async () => {
    await issuedTokens();
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    expect(await issuedTokens()).toBe(1);
  });

  it('gets a new token a few minutes before the old one expires', async () => {
    await issuedTokens();
    await db.integrationToken.update({
      where: { source: 'PROVIDER' },
      data: { expiresAt: new Date(Date.now() + 4 * 60_000) },
    });
    expect(await issuedTokens()).toBe(1);

    const store = new TokenStore(db);
    let count = 0;
    const request = async () => ({
      accessToken: `${++count}`,
      expiresAt: new Date(Date.now() + 6 * 60_000),
    });
    await db.$executeRaw`TRUNCATE "IntegrationToken"`;
    expect(await store.accessToken(request)).toBe('1');
    expect(await store.accessToken(request)).toBe('1');
    vi.spyOn(Date, 'now').mockReturnValue(new Date().getTime() + 2 * 60_000);
    expect(await store.accessToken(request)).toBe('2');
  });

  it.each([undefined, '', 'c2hvcnQ=', Buffer.alloc(33).toString('base64'), '!'.repeat(44)])(
    'refuses to start with the key %s',
    (key) => {
      vi.stubEnv('TOKEN_ENCRYPTION_KEY', key);
      expect(() => new TokenStore(db)).toThrow('TOKEN_ENCRYPTION_KEY');
    },
  );

  it('is checked when the worker starts', async () => {
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'c2hvcnQ=');
    await expect(startTestWorker()).rejects.toThrow('TOKEN_ENCRYPTION_KEY');
  });
});
