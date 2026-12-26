import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaService } from '../src/db/prisma.service.js';
import type { Role } from '../src/generated/prisma/client.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { createListing, createOrder } from './helpers/factories.js';
import { overrider, type Prices, seedPrices } from './helpers/prices.js';
import { signIn, type Staff } from './helpers/staff.js';

let testApp: TestApp;
let db: PrismaService;
let prices: Prices;
let staff: Record<Role, Staff>;

beforeAll(async () => {
  testApp = await startTestApp();
  db = testApp.db;
  prices = await seedPrices(db);
  staff = {
    ADMIN: await signIn(testApp.app, db),
    OPERATIONS: await signIn(testApp.app, db, 'OPERATIONS'),
    FINANCE: await signIn(testApp.app, db, 'FINANCE'),
  };
});

afterAll(() => testApp?.close());

const waiting = async (role: Role) => {
  const { status, body } = await staff[role].get('/admin/waiting');
  expect(status).toBe(200);
  return body as {
    orders: number;
    refunds: number;
    listingsOverLimit: number;
    listingProblems: number;
    failedImports: number;
    productsOffSale: Record<string, number>;
    pricesNotTaken: Record<string, number>;
    pricesBelowCost: Record<string, number>;
  };
};
/** How many the list has that the dashboard leads to. */
const listed = async (path: string, query: object) => {
  const { status, body } = await staff.ADMIN.get(path, { limit: 100, ...query });
  expect(status, JSON.stringify(body)).toBe(200);
  return body.items.length as number;
};

describe('GET /admin/waiting', () => {
  it('is all zero while there is nothing to do', async () => {
    expect(await waiting('ADMIN')).toEqual({
      orders: 0,
      refunds: 0,
      listingsOverLimit: 0,
      listingProblems: 0,
      failedImports: 0,
      productsOffSale: { SHOPEE: 0, LAZADA: 0 },
      pricesNotTaken: { SHOPEE: 0, LAZADA: 0 },
      pricesBelowCost: { WEBSITE: 0, SHOPEE: 0, LAZADA: 0 },
    });
  });

  it('counts what the lists show, with as many statements for much as for nothing', async () => {
    const before = await countQueries(() => waiting('ADMIN'));

    const orders = [await createOrder(db, { channel: 'WEBSITE' }), await createOrder(db), await createOrder(db)];
    await db.order.updateMany({
      where: { id: { in: orders.slice(1).map(({ id }) => id) } },
      data: { status: 'NEEDS_ATTENTION', attentionReason: 'DELIVERY_FAILED' },
    });
    await db.refund.create({
      data: {
        orderId: orders[0]!.id,
        channel: 'WEBSITE',
        requestKey: 'KEY-1',
        status: 'REQUESTED',
        reason: 'test',
      },
    });
    const draft = await createListing(db, { channel: 'LAZADA' });
    await db.listing.update({ where: { id: draft.id }, data: { marketplaceStatus: 'FAILED' } });
    await db.marketplaceFetch.create({
      data: { channel: 'SHOPEE', kind: 'ORDER', externalId: 'X1', status: 'FAILED', requestedAt: new Date() },
    });
    const { id: variationId } = await prices.variation('1GB/4d', 'SHOPEE');
    await db.listingVariation.update({ where: { id: variationId }, data: { pushStatus: 'FAILED' } });
    // Not of a listing that sells: that is no price that buyers wait for.
    await db.listingVariation.updateMany({ where: { listingId: draft.id }, data: { pushStatus: 'FAILED' } });
    // The provider stops selling two products of a live listing on Shopee. One of them is also in a
    // live listing on Lazada, the other in none there. Neither counts for a draft or an old listing.
    const [taken, other] = ['1GB/5d', '1GB/6d'].map(prices.productId);
    await db.providerProduct.updateMany({
      where: { id: { in: [taken!, other!] } },
      data: { onSale: false },
    });
    await db.listingVariation.updateMany({
      where: { channel: 'LAZADA', productId: other! },
      data: { active: false },
    });
    await db.providerProduct.updateMany({
      where: { variations: { some: { listingId: draft.id } } },
      data: { onSale: false },
    });
    // It costs MYR 75.92.
    await overrider(staff.ADMIN, prices)({ '3GB/12d': '70.00' }, { confirmBelowCost: true });
    // After that, as a new price decides anew about it.
    await db.listing.update({ where: { id: prices.shopee }, data: { limitBreach: true } });

    let found!: Awaited<ReturnType<typeof waiting>>;
    const after = await countQueries(async () => (found = await waiting('ADMIN')));
    expect(after.count).toBe(before.count);
    expect(found).toEqual({
      orders: 2,
      refunds: 1,
      listingsOverLimit: 1,
      listingProblems: 1,
      failedImports: 1,
      productsOffSale: { SHOPEE: 2, LAZADA: 1 },
      pricesNotTaken: { SHOPEE: 1, LAZADA: 0 },
      pricesBelowCost: { WEBSITE: 0, SHOPEE: 1, LAZADA: 0 },
    });
    expect({
      orders: await listed('/admin/orders', { status: 'NEEDS_ATTENTION' }),
      refunds: await listed('/admin/refunds', { needsMe: true }),
      listingsOverLimit: await listed('/admin/listings', { breach: true }),
      listingProblems: await listed('/admin/listings', { marketplace: 'FAILED' }),
      failedImports: await listed('/admin/marketplace-fetches', {}),
      productsOffSale: {
        SHOPEE: await listed('/admin/products', { channel: 'SHOPEE', unlisted: false, onSale: false }),
        LAZADA: await listed('/admin/products', { channel: 'LAZADA', unlisted: false, onSale: false }),
      },
      pricesNotTaken: {
        SHOPEE: await listed('/admin/prices', { channel: 'SHOPEE', pushStatus: 'FAILED' }),
        LAZADA: await listed('/admin/prices', { channel: 'LAZADA', pushStatus: 'FAILED' }),
      },
      pricesBelowCost: {
        WEBSITE: await listed('/admin/prices', { channel: 'WEBSITE', belowCost: true }),
        SHOPEE: await listed('/admin/prices', { channel: 'SHOPEE', belowCost: true }),
        LAZADA: await listed('/admin/prices', { channel: 'LAZADA', belowCost: true }),
      },
    }).toEqual(found);
  });

  it('counts the refunds that someone with this role can do something about', async () => {
    // It waits for an admin's decision.
    expect((await waiting('OPERATIONS')).refunds).toBe(0);
    expect((await waiting('FINANCE')).refunds).toBe(0);
    expect((await waiting('OPERATIONS')).orders).toBe(2);
  });
});
