import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from './config.js';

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
