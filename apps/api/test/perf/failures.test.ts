import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OrderLists } from '../../src/orders/order-lists.service.js';
import { check } from './perf-check.js';
import { measureReportsAtOnce } from './reports-at-once.js';
import type { Services } from './services.js';

beforeEach(() => void vi.spyOn(console, 'log').mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

it('lists a case that sent no statement, and goes on', async () => {
  const silent = { limitMs: 1, run: () => Promise.resolve(), sends: /x/ };
  expect(await check([{ name: 'A', ...silent }, { name: 'B', ...silent }], new Map())).toEqual([
    'A: sent no statement',
    'B: sent no statement',
  ]);
});

const beside = (list: () => Promise<unknown>) => {
  const profit = () => new Promise((resolve) => setTimeout(resolve, 130));
  const api = { get: (type: unknown) => (type === OrderLists ? { list } : { profit }) };
  return measureReportsAtOnce({ api } as unknown as Services);
};

it('lists order lists that failed while reports were made', async () => {
  let asked = 0;
  const failures = await beside(() =>
    ++asked === 1 ? Promise.reject(new Error('timeout exceeded')) : Promise.resolve(),
  );
  expect(failures).toEqual([
    expect.stringMatching(/^Order lists beside 1 report\(s\): 1 of \d+ failed: Error: timeout exceeded$/),
  ]);
  expect(await beside(() => Promise.resolve())).toEqual([]);
});
