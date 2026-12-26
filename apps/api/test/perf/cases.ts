import { money } from '@esim/domain';
import { AuditController } from '../../src/audit/audit.controller.js';
import { WaitingController } from '../../src/dashboard/waiting.controller.js';
import { AdminFetchesController } from '../../src/channels/admin-fetches.controller.js';
import { PrismaService } from '../../src/db/prisma.service.js';
import { FinanceService } from '../../src/finance/finance.service.js';
import { OrderPageController } from '../../src/fulfilment/order-page.controller.js';
import { OrderPageLinks } from '../../src/fulfilment/page-links.js';
import { PurchaseService } from '../../src/fulfilment/purchase.service.js';
import { ReconcileService } from '../../src/fulfilment/reconcile.service.js';
import { ListingLists } from '../../src/listings/listing-lists.service.js';
import { OrderLists } from '../../src/orders/order-lists.service.js';
import { Cleanup } from '../../src/outbox/cleanup.js';
import { OutboxRelay } from '../../src/outbox/relay.js';
import { Sweeper } from '../../src/outbox/sweeper.js';
import { PriceLists } from '../../src/pricing/price-lists.service.js';
import { PricingService } from '../../src/pricing/pricing.service.js';
import { RefundLists } from '../../src/refunds/refund-lists.service.js';
import { type GroupBy, ReportsService } from '../../src/reports/reports.service.js';
import type { Services } from './services.js';

export interface Case {
  name: string;
  limitMs: number;
  run: () => Promise<unknown>;
  /** The statement that it is about, which must be sent. */
  sends: RegExp;
  /** How many rows that has to give or change, 1 if left out. */
  atLeast?: number;
  /** A report of a whole year is made of a whole table. */
  mayReadAll?: boolean;
}

const LIMIT_MS = 100;
const YEAR_LIMIT_MS = 2000;
const DAY_MS = 86_400_000;

export const daysAgo = (days: number) =>
  new Date(Date.now() - days * DAY_MS + 8 * 3_600_000).toISOString().slice(0, 10);

/** The parameters are those of the data that is there. */
export async function measuredCases({ api, worker }: Services) {
  const db = api.get(PrismaService, { strict: false });
  const of = <T>(from: Services['api'], type: new (...args: never[]) => T) =>
    from.get<T>(type, { strict: false });
  const orders = of(api, OrderLists);
  const refunds = of(api, RefundLists);
  const listings = of(api, ListingLists);
  const prices = of(api, PriceLists);
  const pricing = of(api, PricingService);
  const reports = of(api, ReportsService);
  const sweeper = of(worker, Sweeper) as unknown as {
    sweeps: Map<string, object>;
    run: (name: string, sweep: object) => Promise<number>;
  };

  const one = async <T>(sql: string) => (await db.$queryRawUnsafe<T[]>(sql))[0]!;
  const admin = await one<{ id: string }>(`SELECT id FROM "User" WHERE role = 'ADMIN' LIMIT 1`);
  const setting = await one<{ id: string }>(
    `SELECT id FROM "PricingSetting" ORDER BY id DESC LIMIT 1`,
  );
  const middle = await one<{ id: string; orderedAt: Date }>(
    `SELECT id, "orderedAt" FROM "Order" WHERE "orderedAt" < now() - interval '200 days'
     ORDER BY "orderedAt" DESC LIMIT 1`,
  );
  // With several items and purchases that had to be tried again.
  const large = await one<{ id: string; number: string; buyerEmail: string }>(
    `SELECT o.id, o."externalOrderId" AS number, o."buyerEmail" FROM "EsimPurchase" p
     JOIN "EsimUnit" u ON u.id = p."unitId" JOIN "OrderItem" i ON i.id = u."orderItemId"
     JOIN "Order" o ON o.id = i."orderId"
     WHERE o."buyerEmail" IS NOT NULL AND o."accessTokenHash" IS NOT NULL AND o."orderedAt" > now() - interval '90 days'
     GROUP BY o.id ORDER BY count(*) DESC, o.id LIMIT 1`,
  );
  const pageUrl = await of(worker, OrderPageLinks).create(large.id);
  const token = pageUrl.slice(pageUrl.lastIndexOf('/') + 1);
  const unsent = await one<{ id: string }>(
    `SELECT p.id FROM "EsimPurchase" p JOIN "EsimUnit" u ON u.id = p."unitId"
     WHERE p.status = 'CREATED' AND u.status = 'PENDING' AND NOT u."deliveryHold" LIMIT 1`,
  );
  const products = await db.$queryRawUnsafe<{ id: string }[]>(
    `SELECT p.id FROM "ProviderProduct" p JOIN "ListingVariation" v ON v."productId" = p.id
     WHERE v.channel = 'SHOPEE' AND v.active ORDER BY p.id LIMIT 200`,
  );

  const list = (name: string, filters: Parameters<OrderLists['list']>[0], atLeast = 51): Case => ({
    name: `Orders: ${name}`,
    limitMs: LIMIT_MS,
    run: () => orders.list(filters),
    sends: /FROM "Order" o WHERE/,
    atLeast,
  });
  const limit = 50;
  const busyDay = new Date(Date.now() - 45 * DAY_MS);
  busyDay.setUTCHours(0, 0, 0, 0);
  const cursor = { at: middle.orderedAt, id: middle.id };


  const report = (
    days: number,
    name: string,
    run: (filters: { from: string; to: string }) => Promise<unknown>,
    /** How long ago it ends. */
    endedAgo: number,
  ): Case => ({
    name: `Report, ${days} days: ${name}`,
    limitMs: days > 31 ? YEAR_LIMIT_MS : LIMIT_MS,
    run: () => run({ from: daysAgo(endedAgo + days - 1), to: daysAgo(endedAgo) }),
    sends: /FROM "OrderItemFinance" WHERE/,
    mayReadAll: days > 31,
  });
  const reportsOf = (days: number, suffix = '', endedAgo = 0) => [
    ...(['day', 'channel', 'destination'] as GroupBy[]).map((groupBy) =>
      report(
        days,
        `profit by ${groupBy}${suffix}`,
        (filters) => reports.profit(filters, groupBy),
        endedAgo,
      ),
    ),
    report(
      days,
      `refund rate by day${suffix}`,
      (filters) => reports.refundRate(filters, 'day'),
      endedAgo,
    ),
    report(
      days,
      `best sellers${suffix}`,
      (filters) => reports.bestSellers(filters, 'units', 20),
      endedAgo,
    ),
  ];
  /** The provider can't be reached, so a purchase ends there: the claim was made by then. */
  const claim = () => of(worker, PurchaseService).submit(unsent.id).then(
    () => { throw new Error('The provider must not answer here'); },
    () => undefined,
  );
  const sweep = (name: string, atLeast = 1): Case => ({
    name: `Sweep: ${name}`,
    limitMs: LIMIT_MS,
    run: () => sweeper.run(name, sweeper.sweeps.get(name)!),
    sends: /INSERT INTO "OutboxEvent"/,
    atLeast,
  });
  /** What there is little or nothing for in this data. */
  const RARE = ['price-pushes', 'listings'];

  const usual: Case[] = [
    list('the newest', { limit }),
    list('a page from 200 days ago', { cursor, limit }),
    list('of one channel', { channel: 'LAZADA', limit }),
    list('delivered, of one channel', { status: 'DELIVERED', channel: 'WEBSITE', limit }),
    list('partly delivered', { status: 'PARTIALLY_DELIVERED', limit }),
    list('refunded, a page from 200 days ago', { status: 'REFUNDED', cursor, limit }),
    list('of the busy day', { from: busyDay, to: new Date(busyDay.getTime() + DAY_MS), limit }),
    list('by number', { orderNumber: large.number, limit }, 1),
    list('by email', { buyerEmail: large.buyerEmail, limit }, 1),
    list('that need attention', { status: 'NEEDS_ATTENTION', limit }),
    list('with the rarest attention code', { attention: 'UNKNOWN_SKU', limit }),
    list('with an attention code that none has', { attention: 'SURPLUS_ESIM', limit }, 0),
    {
      name: 'Order detail',
      limitMs: LIMIT_MS,
      run: () => orders.detail(large.id, 'ADMIN'),
      sends: /"EsimPurchase"/,
    },
    {
      name: 'Order page of the buyer',
      limitMs: LIMIT_MS,
      run: () => of(api, OrderPageController).find(token),
      sends: /"accessTokenHash"/,
    },
    {
      name: 'Purchase claim',
      limitMs: LIMIT_MS,
      run: claim,
      sends: /UPDATE "public"."EsimPurchase"/,
    },
    {
      name: 'Relay claim',
      limitMs: LIMIT_MS,
      run: () => of(worker, OutboxRelay).runOnce(),
      sends: /FOR UPDATE SKIP LOCKED/,
      atLeast: 100,
    },
    ...[...sweeper.sweeps.keys()].map((name) => sweep(name, RARE.includes(name) ? 0 : 1)),
    {
      name: 'Reconcile: late purchases',
      limitMs: LIMIT_MS,
      run: () => of(worker, ReconcileService).runOnce(),
      sends: /'purchase\.check'/,
    },
    { name: 'Cleanup', limitMs: LIMIT_MS, run: () => of(worker, Cleanup).runOnce(), sends: /WITH outbox AS/ },
    {
      name: 'Profit of one order',
      limitMs: LIMIT_MS,
      run: () => of(worker, FinanceService).recompute([large.id]),
      sends: /"OrderItemFinance"/,
    },
    {
      name: 'Prices: a new markup for all',
      limitMs: LIMIT_MS,
      run: () =>
        pricing.saveSettings(
          { markup: money('1.6'), usdMyrRate: money('4') },
          { basedOn: setting.id, confirmBelowCost: true },
          admin.id,
        ),
      sends: /UPDATE "ListingVariation"/,
      atLeast: 100,
    },
    {
      name: 'Prices: 200 overrides at once',
      limitMs: LIMIT_MS,
      run: () =>
        pricing.setOverrides(
          'SHOPEE',
          products.map(({ id }) => ({ productId: id, overrideMyr: '50.00' })),
          { confirmBelowCost: true },
          admin.id,
        ),
      sends: /"ChannelPrice"/,
      atLeast: 100,
    },
    {
      name: 'Prices: list, below cost',
      limitMs: LIMIT_MS,
      run: () => prices.list({ channel: 'WEBSITE', belowCost: true, limit } as never, 'ADMIN'),
      sends: /FROM "ProviderProduct" p/,
      atLeast: 51,
    },
    ...(['ADMIN', 'OPERATIONS', 'FINANCE'] as const).map((role): Case => ({
      name: `Refunds that need ${role}`,
      limitMs: LIMIT_MS,
      run: () => refunds.list({ needsMe: true, limit } as never, role),
      sends: /FROM "Refund" r JOIN/,
      // Operations only confirms units that a marketplace did not name.
      atLeast: role === 'OPERATIONS' ? 0 : 1,
    })),
    {
      name: 'Refunds: the newest',
      limitMs: LIMIT_MS,
      run: () => refunds.list({ limit } as never, 'ADMIN'),
      sends: /FROM "Refund" r JOIN/,
      atLeast: 51,
    },
    {
      name: 'Listings, with their refused prices',
      limitMs: LIMIT_MS,
      run: () => listings.list({ limit } as never, 'ADMIN'),
      sends: /'FAILED'/,
    },
    {
      name: 'What waits, on the dashboard',
      limitMs: LIMIT_MS,
      run: () => of(api, WaitingController).counts({ role: 'ADMIN' } as never),
      sends: /AS "failedImports"/,
    },
    {
      name: 'Failed imports',
      limitMs: LIMIT_MS,
      run: () => of(api, AdminFetchesController).list({ limit }),
      sends: /"MarketplaceFetch"/,
    },
    {
      name: 'Audit log',
      limitMs: LIMIT_MS,
      run: () => of(api, AuditController).list({ limit }),
      sends: /"AuditLog"/,
    },
    ...reportsOf(30),
    ...reportsOf(30, ', with the busy day', 30),
    ...reportsOf(366),
  ];
  return { usual, lopsided: [sweep('settlements', 1000)] };
}
