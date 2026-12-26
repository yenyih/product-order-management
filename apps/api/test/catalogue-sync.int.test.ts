import { Logger } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CatalogueSync } from '../src/catalogue/catalogue-sync.service.js';
import { Clock } from '../src/clock.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { ProviderClient } from '../src/provider/provider.client.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { catalogueJson, overrider, type Prices, seedPrices } from './helpers/prices.js';
import { signIn, type Staff } from './helpers/staff.js';
import { startTestWorker, type TestWorker } from './helpers/worker.js';

const HOUR = 60 * 60_000;
const SOURCE = 'PROVIDER:PRODUCTS';

let testApp: TestApp;
let db: PrismaService;
let prices: Prices;
let mocks: TestProviderMock;
let worker: TestWorker;
let sync: CatalogueSync;
let admin: Staff;
let set: ReturnType<typeof overrider>;
/** What the provider lists now. */
const listed: Record<string, unknown>[] = [];

beforeAll(async () => {
  listed.push(...structuredClone(catalogueJson.data.list));
  // First, as the API reads the catalogue too.
  mocks = await startTestProvider({ products: listed as never });
  testApp = await startTestApp();
  db = testApp.db;
  prices = await seedPrices(db);
  // Both now know the seeded listings, whatever the provider lists later.
  await Promise.all([mocks.marketplaceState('shopee'), mocks.marketplaceState('lazada')]);
  worker = await startTestWorker();
  sync = worker.app.get(CatalogueSync);
  admin = await signIn(testApp.app, db);
  set = overrider(admin, prices);
});

afterAll(async () => {
  await worker?.close();
  await mocks?.close();
  await testApp?.close();
});

beforeEach(async () => {
  await prices.reset();
  await mocks.reset();
  listed.splice(0, Infinity, ...structuredClone(catalogueJson.data.list));
});

afterEach(() => vi.restoreAllMocks());

let codes: Map<string, string>;
beforeAll(async () => {
  const products = await db.providerProduct.findMany({ select: { id: true, productCode: true } });
  codes = new Map(products.map(({ id, productCode }) => [id, productCode]));
});
const codeOf = (name: string) => codes.get(prices.productId(name))!;
const setCost = (name: string, netPrice: unknown) => {
  listed.find(({ productCode }) => productCode === codeOf(name))!.netPrice = netPrice;
};
const remove = (name: string) => {
  listed.splice(listed.findIndex(({ productCode }) => productCode === codeOf(name)), 1);
};
const product = (name: string) =>
  db.providerProduct.findUniqueOrThrow({ where: { id: prices.productId(name) } });
const isBreached = async () =>
  (await db.listing.findUniqueOrThrow({ where: { id: prices.shopee } })).limitBreach;
const cursor = () => db.syncCursor.findUnique({ where: { source: SOURCE } });
const state = async (name: string, channel: 'SHOPEE' | 'LAZADA' = 'SHOPEE') => {
  const { pushStatus, lastPushedPriceMyr } = await prices.variation(name, channel);
  return [pushStatus, lastPushedPriceMyr?.toFixed(2)];
};
/** Runs it as the timer does, `ms` from now. */
async function runAt(ms: number) {
  const clock = worker.app.get(Clock);
  const now = clock.now.bind(clock);
  const spy = vi
    .spyOn(clock, 'now')
    .mockImplementation(async (tx) => new Date((await now(tx)).getTime() + ms));
  try {
    return await sync.runIfDue();
  } finally {
    spy.mockRestore();
  }
}

describe('a cost change', () => {
  it('is saved, and its price is sent', async () => {
    setCost('1GB/4d', 3);
    await runAt(0);
    expect((await product('1GB/4d')).netPriceUsd.toFixed(2)).toBe('3.00');
    expect(await db.providerCostChange.count()).toBe(1);
    expect(await state('1GB/4d')).toEqual(['PENDING', '17.28']);
    await worker.runAllJobs();
    expect(await state('1GB/4d')).toEqual(['SYNCED', '18.00']);
    expect(await state('1GB/4d', 'LAZADA')).toEqual(['SYNCED', '18.00']);
    expect(await db.listingVariation.count({ where: { pushStatus: { not: 'SYNCED' } } })).toBe(0);
  });

  it('sends nothing where an override decides the price', async () => {
    await set({ '1GB/4d': '18.00' });
    await worker.runAllJobs();
    await db.$executeRaw`TRUNCATE "OutboxEvent"`;
    setCost('1GB/4d', 3.05);
    await runAt(0);
    expect(await state('1GB/4d')).toEqual(['SYNCED', '18.00']);
    expect(await state('1GB/4d', 'LAZADA')).toEqual(['PENDING', '17.28']);
    expect(await db.outboxEvent.count()).toBe(1);
  });

  it('that breaks a listing flags it and sends nothing, until an override mends it', async () => {
    // 113.88 / 12.00 is over 7 times.
    setCost('1GB/4d', 2);
    setCost('1GB/5d', 3.6);
    await runAt(0);
    expect(await isBreached()).toBe(true);
    await worker.runAllJobs();
    expect((await mocks.marketplaceState('shopee')).prices).toEqual({});
    expect(await state('1GB/4d')).toEqual(['PENDING', '17.28']);
    // Lazada has no such limit.
    expect(await state('1GB/4d', 'LAZADA')).toEqual(['SYNCED', '12.00']);

    await set({ '1GB/4d': '17.00' });
    expect(await isBreached()).toBe(false);
    await worker.runAllJobs();
    expect(await state('1GB/4d')).toEqual(['SYNCED', '17.00']);
    // What was held back comes with it.
    expect(await state('1GB/5d')).toEqual(['SYNCED', '21.60']);
  });

  it('that mends a listing clears the flag, and sends what was held back', async () => {
    setCost('1GB/4d', 2);
    await runAt(0);
    setCost('1GB/4d', 2.8);
    await runAt(25 * HOUR);
    expect(await isBreached()).toBe(false);
    await worker.runAllJobs();
    expect(await state('1GB/4d')).toEqual(['SYNCED', '16.80']);
  });

  it('and an override at the same moment never break a limit unnoticed', async () => {
    setCost('1GB/4d', 2.85);
    // 119.80 / 17.28 is fine, and 119.80 / 17.10 is not.
    const [, override] = await Promise.allSettled([runAt(0), set({ '3GB/12d': '119.80' })]);
    expect(await isBreached()).toBe(override.status === 'fulfilled');
  });

  it('waits for settings, overrides and pushes instead of deadlocking', async () => {
    listed.forEach((row) => (row.netPrice = Math.round(Number(row.netPrice) * 110) / 100));
    const errors = vi.spyOn(Logger.prototype, 'error');
    const [, ...others] = await Promise.all([
      sync.runIfDue(),
      set({ '1GB/4d': '20.00', '3GB/12d': '120.00' }),
      set({ '3GB/12d': '121.00', '1GB/4d': '21.00' }, { channel: 'LAZADA' }),
      worker.runAllJobs(),
      admin
        .put('/admin/settings/pricing', {
          markup: '1.5',
          usdMyrRate: '4.1',
          basedOn: prices.settingId,
          confirmBelowCost: true,
        })
        .then(({ status }) => status),
    ]);
    expect(others.at(-1)).toBe(200);
    expect(errors).not.toHaveBeenCalled();
    await worker.runAllJobs({ timeoutMs: 25_000 });
    expect(await state('1GB/4d')).toEqual(['SYNCED', '20.00']);
    expect(await db.listingVariation.count({ where: { pushStatus: { not: 'SYNCED' } } })).toBe(0);
    expect(await db.listing.count({ where: { limitBreach: true } })).toBe(0);
  });

  it('uses the same number of statements for 1 product and for all', async () => {
    await runAt(0);
    const run = async (hours: number) => (await countQueries(() => runAt(hours * HOUR))).count;
    setCost('1GB/4d', 3);
    const one = await run(25);
    listed.forEach((row) => (row.netPrice = Math.round(Number(row.netPrice) * 110) / 100));
    expect(await run(50)).toBe(one);
    expect(await db.providerCostChange.count()).toBeGreaterThan(500);
  });
});

describe('a missing product', () => {
  it('stays on sale when it is missing once, and goes off after 20 hours', async () => {
    remove('1GB/4d');
    await runAt(0);
    expect(await product('1GB/4d')).toMatchObject({ onSale: true, missingSince: expect.any(Date) });
    // Staff may run it more often than once a day.
    expect((await admin.post('/admin/catalogue/sync')).status).toBe(200);
    expect((await product('1GB/4d')).onSale).toBe(true);
    await db.auditLog.deleteMany();
    await runAt(25 * HOUR);
    expect((await product('1GB/4d')).onSale).toBe(false);
    // Marketplaces go on selling it, so staff have to know.
    expect(await db.auditLog.findMany()).toMatchObject([
      { actorId: null, action: 'catalogue.sync', after: { delisted: 1, costChanged: 0 } },
    ]);
    await runAt(50 * HOUR);
    expect(await db.auditLog.count()).toBe(1);
  });

  it('starts from the beginning once it was back', async () => {
    remove('1GB/4d');
    await runAt(0);
    listed.splice(0, Infinity, ...structuredClone(catalogueJson.data.list));
    await runAt(25 * HOUR);
    expect((await product('1GB/4d')).missingSince).toBeNull();
    remove('1GB/4d');
    await runAt(50 * HOUR);
    expect((await product('1GB/4d')).onSale).toBe(true);
  });

  it('counts as there if its row cannot be read', async () => {
    remove('1GB/4d');
    await runAt(0);
    listed.push({ ...structuredClone(catalogueJson.data.list[0]), productCode: codeOf('1GB/4d'), netPrice: -1 });
    await runAt(25 * HOUR);
    expect(await product('1GB/4d')).toMatchObject({ onSale: true, missingSince: null });
  });

  it('is not counted while a row does not say which product it is', async () => {
    remove('1GB/4d');
    await runAt(0);
    listed.push({ netPrice: 1 });
    remove('1GB/5d');
    await runAt(25 * HOUR);
    expect((await product('1GB/4d')).onSale).toBe(true);
    expect((await product('1GB/5d')).missingSince).toBeNull();
  });
});

describe('the daily run', () => {
  const runs = () => vi.spyOn(worker.app.get(ProviderClient), 'listProducts');

  it('comes once a day', async () => {
    const calls = runs();
    await runAt(0);
    await runAt(23 * HOUR);
    expect(calls).toHaveBeenCalledTimes(1);
    await runAt(24 * HOUR + 60_000);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('is tried again an hour after it failed, and changes nothing', async () => {
    const calls = runs();
    listed.splice(0);
    await runAt(0);
    expect(await db.providerProduct.count({ where: { onSale: true, missingSince: null } })).toBe(570);
    expect((await cursor())!.lastPolledAt.getTime()).toBe(0);
    listed.push(...structuredClone(catalogueJson.data.list));
    await runAt(HOUR / 2);
    expect(calls).toHaveBeenCalledTimes(1);
    await runAt(HOUR + 60_000);
    expect(calls).toHaveBeenCalledTimes(2);
    expect(await cursor()).toMatchObject({ failedAt: null, leasedUntil: null });
    expect((await cursor())!.lastPolledAt.getTime()).toBeGreaterThan(0);
  });

  it('logs when the next try after a failure is due', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    listed.splice(0);
    await runAt(0);
    const { failedAt } = (await cursor())!;
    const due = new Date(failedAt!.getTime() + HOUR).toISOString();
    expect(errors).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(due));
    // Nothing was saved about this one, so it doesn't wait for an hour.
    const workerDb = worker.app.get(PrismaService);
    vi.spyOn(workerDb.syncCursor, 'createMany').mockRejectedValueOnce(new Error('down'));
    errors.mockClear();
    await runAt(2 * HOUR);
    expect(errors).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('5 minutes'));
  });

  it('says that the lease has to end first if the failure could not be saved', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const workerDb = worker.app.get(PrismaService);
    const client = worker.app.get(ProviderClient);
    vi.spyOn(client, 'listProducts').mockImplementationOnce(async () => {
      vi.spyOn(workerDb.syncCursor, 'updateMany').mockRejectedValueOnce(new Error('down'));
      throw new Error('no catalogue');
    });
    await runAt(0);
    expect(errors).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/once its lease has ended, within about 15 minutes: no catalogue/),
    );
    expect((await cursor())!.leasedUntil).not.toBeNull();
  });

  it('is recorded without an actor if it changed a cost', async () => {
    await runAt(0);
    expect(await db.auditLog.count()).toBe(0);
    await set({ '1GB/5d': '20.00' }, { channel: 'LAZADA', confirmBelowCost: true });
    await db.auditLog.deleteMany();
    setCost('1GB/4d', 2);
    setCost('1GB/5d', 5.2);
    await runAt(25 * HOUR);
    const found = {
      products: 570,
      rejected: 0,
      inserted: 0,
      costChanged: 2,
      delisted: 0,
      belowCost: { WEBSITE: 0, SHOPEE: 0, LAZADA: 1 },
      breached: 1,
    };
    const entry = { actorId: null, action: 'catalogue.sync', entity: 'SyncCursor', entityId: SOURCE };
    expect(await db.auditLog.findMany()).toMatchObject([{ ...entry, before: null, after: found }]);
    // Nothing has changed since.
    await runAt(50 * HOUR);
    expect(await db.auditLog.count()).toBe(1);
  });

  it('is done by one worker at a time', async () => {
    const calls = runs();
    await Promise.all([sync.runIfDue(), sync.runIfDue(), sync.runIfDue()]);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it('saves nothing after another run has taken over', async () => {
    setCost('1GB/4d', 3);
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const client = worker.app.get(ProviderClient);
    const read = client.listProducts.bind(client);
    vi.spyOn(client, 'listProducts').mockImplementationOnce(async () => {
      const products = await read();
      await db.syncCursor.update({
        where: { source: SOURCE },
        data: { leasedUntil: new Date(Date.now() + HOUR) },
      });
      return products;
    });
    await sync.runIfDue();
    expect(await db.providerCostChange.count()).toBe(0);
    expect((await cursor())!.leasedUntil).not.toBeNull();
    expect(errors).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^The catalogue sync failed, another run has taken over: /),
    );
    expect(await db.auditLog.count()).toBe(0);
  });
});

describe('POST /admin/catalogue/sync', () => {
  const start = (staff = admin) => staff.post('/admin/catalogue/sync');

  it('runs at once, says what it found, and is recorded', async () => {
    await runAt(0);
    setCost('1GB/4d', 3);
    const { status, body } = await start();
    const found = {
      products: 570,
      rejected: 0,
      inserted: 0,
      costChanged: 1,
      delisted: 0,
      belowCost: { WEBSITE: 0, SHOPEE: 0, LAZADA: 0 },
      breached: 0,
    };
    expect([status, body]).toEqual([200, found]);
    expect(await db.auditLog.findMany()).toMatchObject([
      { actorId: admin.user.id, action: 'catalogue.sync', entityId: SOURCE, after: found },
    ]);
  });

  it('says how many prices are below cost and listings in breach because of it', async () => {
    await runAt(0);
    await set({ '1GB/4d': '12.00', '1GB/5d': '1.00' }, { channel: 'LAZADA', confirmBelowCost: true });
    await set({ '3GB/12d': '113.88' });
    await db.auditLog.deleteMany();
    const lines = vi.spyOn(Logger.prototype, 'log');
    // Now 12.40 and under the override. The other override was under its cost before.
    setCost('1GB/4d', 3.1);
    setCost('1GB/5d', 3.6);
    // 12.00 on Shopee, which is 9.49 times under the highest.
    setCost('1GB/6d', 2);
    const { body } = await start();
    const found = { belowCost: { WEBSITE: 0, SHOPEE: 0, LAZADA: 1 }, breached: 1 };
    expect(body).toMatchObject(found);
    expect(await db.auditLog.findMany()).toMatchObject([{ after: found }]);
    const said = lines.mock.calls.map(([line]) => String(line)).find((line) => /570 products/.test(line));
    expect(said).toMatch(/in breach: 1/);
    expect(said).toMatch(/LAZADA 1/);
    expect(said).not.toMatch(/12\.40|3\.1/);
    // It stays so, and is not news the second time.
    expect((await start()).body).toMatchObject({
      belowCost: { WEBSITE: 0, SHOPEE: 0, LAZADA: 0 },
      breached: 0,
    });
  });

  it('is refused while one is running', async () => {
    await runAt(0);
    await db.syncCursor.updateMany({ data: { leasedUntil: new Date(Date.now() + HOUR) } });
    const { status, body } = await start();
    expect([status, body.code]).toEqual([409, 'SYNC_RUNNING']);
  });

  it('says if the provider does not answer', async () => {
    await mocks.scenario('products', 'fail:9999', 5);
    const { status, body } = await start();
    expect([status, body.code]).toEqual([502, 'PROVIDER_FAILED']);
    expect(await cursor()).toMatchObject({ leasedUntil: null, failedAt: expect.any(Date) });
  });

  it('is only for who may change settings', async () => {
    expect((await start(await signIn(testApp.app, db, 'OPERATIONS'))).status).toBe(403);
    expect((await start(await signIn(testApp.app, db, 'FINANCE'))).status).toBe(403);
  });
});

describe('GET /admin/catalogue', () => {
  const read = async (staff = admin) => {
    const { status, body } = await staff.get('/admin/catalogue');
    expect(status).toBe(200);
    return body as { checkedAt: string | null; failedAt: string | null; isChecking: boolean };
  };

  it('says when the provider was last asked, and how that went', async () => {
    expect(await read()).toEqual({ checkedAt: null, failedAt: null, isChecking: false });
    await runAt(0);
    const { lastPolledAt } = (await cursor())!;
    const operations = await signIn(testApp.app, db, 'OPERATIONS');
    expect(await read(operations)).toEqual({
      checkedAt: lastPolledAt.toISOString(),
      failedAt: null,
      isChecking: false,
    });

    listed.splice(0);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    await runAt(25 * HOUR);
    const { failedAt } = (await cursor())!;
    expect(await read()).toEqual({
      checkedAt: lastPolledAt.toISOString(),
      failedAt: failedAt!.toISOString(),
      isChecking: false,
    });
  });

  it('has no time for a first run that failed or is still going on', async () => {
    const start = (data: object) =>
      db.syncCursor.create({ data: { source: SOURCE, lastPolledAt: new Date(0), ...data } });
    await start({ leasedUntil: new Date(Date.now() + HOUR) });
    expect(await read()).toEqual({ checkedAt: null, failedAt: null, isChecking: true });
  });
});

describe('GET /admin/catalogue/cost-changes', () => {
  it('lists the newest first, by pages, for those who may see costs', async () => {
    setCost('1GB/4d', 3);
    await runAt(0);
    setCost('1GB/4d', 3.5);
    await runAt(25 * HOUR);
    const finance = await signIn(testApp.app, db, 'FINANCE');
    const page = async (query: object) =>
      (await finance.get('/admin/catalogue/cost-changes', query)).body as {
        items: { product: { productCode: string }; oldUsd: string; newUsd: string }[];
        nextCursor: string | null;
      };
    const first = await page({ limit: 1 });
    expect(first.items).toEqual([
      {
        id: expect.any(String) as string,
        detectedAt: expect.any(String) as string,
        product: {
          id: prices.productId('1GB/4d'),
          productCode: codeOf('1GB/4d'),
          name: expect.stringContaining('1GB') as string,
        },
        oldUsd: '3.00',
        newUsd: '3.50',
      },
    ]);
    const second = await page({ limit: 1, cursor: first.nextCursor });
    expect(second.items).toMatchObject([{ oldUsd: '2.88', newUsd: '3.00' }]);
    expect(second.nextCursor).toBeNull();

    const operations = await signIn(testApp.app, db, 'OPERATIONS');
    expect((await operations.get('/admin/catalogue/cost-changes')).status).toBe(403);
    expect((await finance.get('/admin/catalogue/cost-changes', { limit: 101 })).status).toBe(400);
  });
});
