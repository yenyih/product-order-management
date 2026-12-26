import { readFileSync } from 'node:fs';
import { money, toText } from '@esim/domain';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PrismaService } from '../src/db/prisma.service.js';
import { type SampleOrder, seedSampleOrders } from '../src/sample-orders.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { seedDatabase } from './helpers/seed.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

const json = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../data/${name}.json`, import.meta.url), 'utf8'));
const samples = json('sample-orders') as SampleOrder[];

let testApp: TestApp;
let db: PrismaService;
let mocks: TestProviderMock;
let worker: TestWorker;

beforeAll(async () => {
  mocks = await startTestProvider({ sampleOrders: samples });
  testApp = await startTestApp();
  db = testApp.db;
  await seedDatabase(json('provider-products'));
  worker = await startTestWorker();
});

afterAll(async () => {
  await worker?.close();
  await mocks?.close();
  await testApp?.close();
});

it('seeds past orders for every kind of refund, and the worker works out their profit', async () => {
  const { count } = await countQueries(() => seedSampleOrders(db, samples));
  // A fixed number, whatever the number of orders.
  expect(count).toBeLessThan(25);
  await worker.runAllJobs();

  const orders = await db.order.findMany({
    select: { externalOrderId: true, finances: { select: { profitMyr: true, state: true, openReasons: true } } },
  });
  const profits = Object.fromEntries(
    orders.map(({ externalOrderId, finances }) => {
      const total = finances.reduce((sum, { profitMyr }) => sum.plus(money(profitMyr)), money('0'));
      // The same for all of its items.
      const { state, openReasons } = finances[0]!;
      return [externalOrderId, [toText(total), state, ...openReasons].join(' ')];
    }),
  );
  expect(profits).toEqual({
    // 17.28 - 11.52
    'SAMPLE-1': '5.76 FINAL',
    // Paid back in full, and the provider credited it all.
    'SAMPLE-2': '0.00 FINAL',
    // 61.44 - 30.00 - 40.96
    'SAMPLE-3': '-9.52 FINAL',
    'SAMPLE-4': '0.00 ESTIMATED CREDIT_PENDING',
    // 17.64 - 1.76 - 11.76
    SAMPLESHP1: '4.12 FINAL',
    // Refunded, and the mock keeps its fee: 17.28 - 1.73 - 17.28
    SAMPLESHP2: '-1.73 FINAL',
    // The refund is 5 days old, and the marketplace has 14 to post it.
    SAMPLESHP3: '-13.52 ESTIMATED SETTLEMENT_STALE',
    SAMPLESHP4: '11.88 FINAL',
    '300000000000001': '14.34 FINAL',
    '300000000000002': '-3.24 FINAL',
    '300000000000003': '-13.25 ESTIMATED CREDIT_PENDING',
    // Three items: 2 x 4.12, and the fee of the refunded one.
    '300000000000004': '6.48 FINAL',
  });
  expect(await db.marketplaceFetch.count()).toBe(0);

  const used = await db.refundLine.findMany({
    where: { usageAtRequest: 'USED' },
    select: { terminationResult: true, refund: { select: { order: { select: { externalOrderId: true } } } } },
  });
  // The provider can end an eSIM on a K7 card, and not on the ab2 cards of the other two.
  expect(
    Object.fromEntries(
      used.map(({ refund, terminationResult }) => [refund.order.externalOrderId, terminationResult]),
    ),
  ).toEqual({
    'SAMPLE-3': 'NOT_SUPPORTED',
    SAMPLESHP3: 'NOT_SUPPORTED',
    '300000000000003': 'DONE',
  });
});

it('leaves a database that has orders alone', async () => {
  const before = await db.order.count();
  await seedSampleOrders(db, [{ ...samples[0]!, id: 'ANOTHER' }]);
  expect(await db.order.count()).toBe(before);
});
