import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  loadConfig,
  marketplaceGoLiveAt,
  orderPageConfig,
  trustedProxies,
  webOrigin,
  websiteConfig,
} from './config.js';

beforeEach(() => {
  vi.stubEnv('DATABASE_URL', 'postgresql://localhost/none');
  vi.stubEnv('VALKEY_URL', 'redis://localhost');
});
afterEach(() => vi.unstubAllEnvs());

it.each([
  [undefined, 3000],
  ['1', 1],
  ['65535', 65535],
])('reads PORT %s as %d', (value, port) => {
  vi.stubEnv('PORT', value);
  expect(loadConfig().port).toBe(port);
});

it.each(['', '0', '-1', '65536', '3000.5', '3e3', 'abc', ' 3000'])('rejects PORT "%s"', (value) => {
  vi.stubEnv('PORT', value);
  expect(() => loadConfig()).toThrow('Invalid PORT');
});

it.each([
  [undefined, 10],
  ['1', 1],
  ['25', 25],
])('reads PROVIDER_CREATE_QPS %s as %d', (value, qps) => {
  vi.stubEnv('PROVIDER_CREATE_QPS', value);
  expect(loadConfig().providerCreateQps).toBe(qps);
});

it.each(['', '0', '-1', '2.5', 'abc'])('rejects PROVIDER_CREATE_QPS "%s"', (value) => {
  vi.stubEnv('PROVIDER_CREATE_QPS', value);
  expect(() => loadConfig()).toThrow('Invalid PROVIDER_CREATE_QPS');
});

it('limits website orders to 50 units unless told otherwise', () => {
  vi.stubEnv('WEBSITE_API_KEY', 'key');
  expect(websiteConfig()).toEqual({ apiKey: 'key', maxUnitsPerOrder: 50 });
  vi.stubEnv('MAX_UNITS_PER_ORDER', '5');
  expect(websiteConfig().maxUnitsPerOrder).toBe(5);
});

it('needs the API key of the website', () => {
  vi.stubEnv('WEBSITE_API_KEY', '');
  expect(() => websiteConfig()).toThrow('Missing environment variable WEBSITE_API_KEY');
});

it('reads the order page settings, without a slash at the end of the address', () => {
  vi.stubEnv('ORDER_PAGE_SECRET', 's'.repeat(32));
  vi.stubEnv('ORDER_PAGE_URL', 'https://shop.example/order/');
  expect(orderPageConfig()).toEqual({ secret: 's'.repeat(32), url: 'https://shop.example/order' });
});

it.each(['', 'too-short', 's'.repeat(31)])('rejects ORDER_PAGE_SECRET "%s"', (value) => {
  vi.stubEnv('ORDER_PAGE_SECRET', value);
  vi.stubEnv('ORDER_PAGE_URL', 'https://shop.example/order');
  expect(() => orderPageConfig()).toThrow('ORDER_PAGE_SECRET');
});

it('reads the time from which marketplace orders count', () => {
  vi.stubEnv('MARKETPLACE_GO_LIVE_AT', '2026-12-24T09:00:00+08:00');
  expect(marketplaceGoLiveAt()).toEqual(new Date('2026-12-24T01:00:00Z'));
});

it.each(['', '2026-12-24', '2026-12-24T09:00:00', 'soon', '2026-13-01T00:00:00Z'])(
  'rejects MARKETPLACE_GO_LIVE_AT "%s"',
  (value) => {
    vi.stubEnv('MARKETPLACE_GO_LIVE_AT', value);
    expect(() => marketplaceGoLiveAt()).toThrow('MARKETPLACE_GO_LIVE_AT');
  },
);

it('reads the address of the back office', () => {
  vi.stubEnv('WEB_ORIGIN', 'https://office.example.com');
  expect(webOrigin()).toBe('https://office.example.com');
});

it.each(['', '*', 'office.example.com', 'https://office.example.com/', 'https://office.example.com/x'])(
  'rejects WEB_ORIGIN "%s"',
  (value) => {
    vi.stubEnv('WEB_ORIGIN', value);
    expect(() => webOrigin()).toThrow('WEB_ORIGIN');
  },
);

it.each([
  [undefined, false],
  ['', false],
  ['2', 2],
  ['10.0.0.0/8, ::1', ['10.0.0.0/8', '::1']],
])('reads TRUST_PROXY %j as %j', (value, expected) => {
  vi.stubEnv('TRUST_PROXY', value);
  expect(trustedProxies()).toEqual(expected);
});

// "true" would believe an address that the client made up.
it.each(['true', '0', '-1', '10.0.0.0/33', '10.0.0.0/8/8', 'proxy', '10.0.0.1,'])(
  'rejects TRUST_PROXY "%s"',
  (value) => {
    vi.stubEnv('TRUST_PROXY', value);
    expect(() => trustedProxies()).toThrow('Invalid TRUST_PROXY');
  },
);
