import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { money, toText } from '@esim/domain';
import { Logger } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ChannelAdapter,
  type Marketplace,
  MarketplaceError,
  NotFoundError,
} from '../src/channels/channel-adapter.js';
import { LazadaAdapter } from '../src/channels/lazada.adapter.js';
import { MarketplaceTokens } from '../src/channels/marketplace-tokens.js';
import { ShopeeAdapter } from '../src/channels/shopee.adapter.js';
import { Clock } from '../src/clock.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { type MarketplaceName, startTestProvider, type TestProviderMock } from './helpers/mocks.js';
import { seedDatabase } from './helpers/seed.js';

const PRODUCT_CODE = 'A-0047-ES-AU-MQ-T-K7-3D/60D-5GB';
const catalogue: unknown = JSON.parse(
  readFileSync(new URL('../../../data/provider-products.json', import.meta.url), 'utf8'),
);

interface Kit {
  channel: Marketplace;
  name: MarketplaceName;
  /** What the marketplace's update call takes at most. */
  priceBatch: number;
  priceCall: string;
  refreshCall: string;
  baseUrlVariable: string;
  newAdapter: (tokens: MarketplaceTokens) => ChannelAdapter;
}
const KITS: Kit[] = [
  {
    channel: 'SHOPEE',
    name: 'shopee',
    priceBatch: 50,
    priceCall: '/api/v2/product/update_price',
    refreshCall: '/api/v2/auth/access_token/get',
    baseUrlVariable: 'SHOPEE_BASE_URL',
    newAdapter: (tokens) => new ShopeeAdapter(tokens),
  },
  {
    channel: 'LAZADA',
    name: 'lazada',
    priceBatch: 20,
    priceCall: '/rest/product/price_quantity/update',
    refreshCall: '/rest/auth/token/refresh',
    baseUrlVariable: 'LAZADA_BASE_URL',
    newAdapter: (tokens) => new LazadaAdapter(tokens),
  },
];

let testApp: TestApp;
let db: PrismaService;
let mocks: TestProviderMock;
let logs: Record<'log' | 'warn' | 'error', ReturnType<typeof vi.spyOn>>;

beforeAll(async () => {
  process.env.MARKETPLACE_TIMEOUT_MS = '250';
  testApp = await startTestApp();
  db = testApp.db;
  await seedDatabase(catalogue);
  mocks = await startTestProvider();
});

afterAll(async () => {
  await mocks?.close();
  await testApp?.close();
  delete process.env.MARKETPLACE_TIMEOUT_MS;
});

beforeEach(async () => {
  await mocks.reset();
  await db.$executeRaw`TRUNCATE "IntegrationToken"`;
  logs = {
    log: vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {}),
    warn: vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}),
    error: vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {}),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(KITS)('$channel client', (kit) => {
  const { channel, name, refreshCall } = kit;
  /** Nothing cached, as another worker or after a restart. */
  const newAdapter = () => kit.newAdapter(new MarketplaceTokens(db, new Clock()));
  const sku = () => `${channel === 'SHOPEE' ? 'SHP' : 'LZD'}-${PRODUCT_CODE}`;
  const create = (body: object = {}) =>
    mocks.marketplace(name, 'create', { items: [{ sku: sku() }], ...body });
  const calls = async (path: string) =>
    (await mocks.marketplaceState(name)).calls.filter((call) => call === path).length;
  const row = () => db.integrationToken.findUniqueOrThrow({ where: { source: channel } });
  const errors = () => logs.error.mock.calls.map(([line]: unknown[]) => String(line));

  describe('tokens', () => {
    it('are renewed once, stored encrypted, and shared', async () => {
      const id = await create();
      const adapter = newAdapter();
      await Promise.all([adapter.fetchOrder(id), adapter.fetchOrder(id), adapter.fetchOrder(id)]);
      await newAdapter().fetchOrder(id);
      expect(await calls(refreshCall)).toBe(1);
      const stored = await row();
      expect(JSON.stringify(stored)).not.toMatch(/(SHOPEE|LAZADA)\.|refresh-token/);
      expect(stored).toMatchObject({ renewingUntil: null, renewalError: null });
      expect(await db.integrationToken.count()).toBe(1);
    });

    it('are renewed by one of two workers, while the other waits', async () => {
      const id = await create();
      const orders = await Promise.all([newAdapter().fetchOrder(id), newAdapter().fetchOrder(id)]);
      expect(orders.map((order) => order.externalOrderId)).toEqual([id, id]);
      expect(await calls(refreshCall)).toBe(1);
      expect(errors()).toEqual([]);
    });

    it('are renewed before they expire, with the newest refresh token', async () => {
      const id = await create();
      await newAdapter().fetchOrder(id);
      await db.integrationToken.updateMany({ data: { expiresAt: new Date(Date.now() + 4 * 60_000) } });
      await newAdapter().fetchOrder(id);
      expect(await calls(refreshCall)).toBe(2);
      expect((await row()).expiresAt.getTime()).toBeGreaterThan(Date.now() + 60 * 60_000);
    });

    it('are renewed when the marketplace refuses one, and the call is sent again', async () => {
      const id = await create();
      const adapter = newAdapter();
      await adapter.fetchOrder(id);
      await mocks.scenario(`${name}.orders`, 'token_expired');
      expect((await adapter.fetchOrder(id)).externalOrderId).toBe(id);
      expect(await calls(refreshCall)).toBe(2);
    });

    it('survive a renewal that failed before it used anything up', async () => {
      const id = await create();
      await mocks.scenario(`${name}.token`, 'fail');
      await expect(newAdapter().fetchOrder(id)).rejects.toThrow('HTTP 500');
      expect(await row()).toMatchObject({ renewingUntil: null, renewalError: null });
      expect((await newAdapter().fetchOrder(id)).externalOrderId).toBe(id);
    });

    it('need the seller once a reply with new ones is lost, and say so without a loop', async () => {
      const id = await create();
      await mocks.scenario(`${name}.token`, 'timeout_after_accept');
      await expect(newAdapter().fetchOrder(id)).rejects.toThrow('TimeoutError');
      await expect(newAdapter().fetchOrder(id)).rejects.toThrow('has to authorise the shop again');
      expect(await row()).toMatchObject({ renewalError: 'REFRESH_TOKEN_REFUSED' });
      const before = await calls(refreshCall);
      await expect(newAdapter().fetchOrder(id)).rejects.toThrow('has to authorise the shop again');
      expect(await calls(refreshCall)).toBe(before);
    });

    it('take over from a worker that died while renewing, and report it', async () => {
      const id = await create();
      await newAdapter().fetchOrder(id);
      await db.integrationToken.updateMany({
        data: { expiresAt: new Date(), renewingUntil: new Date(Date.now() - 1000) },
      });
      await newAdapter().fetchOrder(id);
      expect(errors()).toEqual([expect.stringContaining('never saved its result')]);
      expect(await row()).toMatchObject({ renewingUntil: null });
    });

    it('go on working when they cannot be saved, and are saved later', async () => {
      const id = await create();
      const adapter = newAdapter();
      let fail = true;
      const save = db.integrationToken.updateMany.bind(db.integrationToken);
      vi.spyOn(db.integrationToken, 'updateMany').mockImplementation(((args: {
        data: { refreshTokenEncrypted?: string };
      }) => {
        if (fail && args.data.refreshTokenEncrypted) return Promise.reject(new Error('down'));
        return save(args as Parameters<typeof save>[0]);
      }) as unknown as typeof save);
      const before = await adapter.fetchOrder(id).then(row);
      expect(errors()).toEqual([expect.stringContaining(`Could not save the new ${channel} tokens`)]);

      fail = false;
      await adapter.fetchOrder(id);
      const after = await row();
      expect(after.refreshTokenEncrypted).not.toBe(before.refreshTokenEncrypted);
      expect(after.renewingUntil).toBeNull();
      await newAdapter().fetchOrder(id);
      expect(await calls(refreshCall)).toBe(1);
    });

    it('are reported when the row they belong to has changed meanwhile', async () => {
      const id = await create();
      const save = db.integrationToken.updateMany.bind(db.integrationToken);
      vi.spyOn(db.integrationToken, 'updateMany').mockImplementation(((args: {
        data: { refreshTokenEncrypted?: string };
      }) =>
        args.data.refreshTokenEncrypted
          ? db.integrationToken.deleteMany().then(() => save(args as Parameters<typeof save>[0]))
          : save(args as Parameters<typeof save>[0])) as unknown as typeof save);
      expect((await newAdapter().fetchOrder(id)).externalOrderId).toBe(id);
      expect(errors()).toEqual([expect.stringContaining(`The new ${channel} tokens were not saved`)]);
    });

    it('that cannot be read are kept, and reported', async () => {
      const id = await create();
      await newAdapter().fetchOrder(id);
      const before = await row();
      vi.stubEnv('TOKEN_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
      await expect(newAdapter().fetchOrder(id)).rejects.toThrow('cannot be read');
      expect(await row()).toEqual(before);
    });
  });

  describe('calls', () => {
    it('follow no redirect', async () => {
      const paths: string[] = [];
      const server: Server = createServer((incoming, response) => {
        paths.push(incoming.url!.split('?')[0]!);
        response.writeHead(307, { Location: '/elsewhere' }).end('{}');
      }).listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const id = await create();
        await newAdapter().fetchOrder(id);
        const { port } = server.address() as AddressInfo;
        vi.stubEnv(kit.baseUrlVariable, `http://127.0.0.1:${port}`);
        await expect(newAdapter().fetchOrder(id)).rejects.toThrow('HTTP 307');
        expect(paths).not.toContain('/elsewhere');
      } finally {
        server.close();
      }
    });
  });

  it('has the listings that the seed says are live', async () => {
    const seeded = await db.listingVariation.findMany({
      where: { channel },
      select: {
        sku: true,
        externalSkuId: true,
        lastPushedPriceMyr: true,
        listing: { select: { externalItemId: true } },
      },
    });
    const { listings } = await mocks.marketplaceState(name);
    const byId = (a: { sku: string }, b: { sku: string }) => (a.sku < b.sku ? -1 : 1);
    expect(listings.length).toBeGreaterThan(100);
    expect(
      listings.map(({ sku, skuId, itemId, price }) => ({ sku, skuId, itemId, price })).sort(byId),
    ).toEqual(
      seeded
        .map((variation) => ({
          sku: variation.sku,
          skuId: variation.externalSkuId,
          itemId: variation.listing.externalItemId,
          price: variation.lastPushedPriceMyr!.toFixed(2),
        }))
        .sort(byId),
    );
  });

  describe('updatePrices', () => {
    /** SKUs of one item. The last of several is made up, and so are more if it has too few. */
    const prices = async (count: number) => {
      const { listings } = await mocks.marketplaceState(name);
      const { itemId } = listings.find((listing) => listing.sku === sku())!;
      const known = listings.filter((listing) => listing.itemId === itemId);
      const unknown = Array.from({ length: count }, (_, index) => `UNKNOWN-${index}`);
      const real = known.map(({ skuId }) => skuId).slice(0, Math.max(1, count - 1));
      const ids = [...real, ...unknown].slice(0, count);
      return { itemId, list: ids.map((id) => ({ externalSkuId: id, priceMyr: '19.90' })) };
    };

    it('keeps to the batch size, and has one result per SKU', async () => {
      const { itemId, list } = await prices(kit.priceBatch + 1);
      const results = await newAdapter().updatePrices(itemId, list);
      expect(results.map(({ externalSkuId }) => externalSkuId)).toEqual(
        list.map(({ externalSkuId }) => externalSkuId),
      );
      expect(await calls(kit.priceCall)).toBe(2);
      // The last batch holds only an unknown SKU.
      expect(results.at(-1)).toMatchObject({ outcome: 'REFUSED', error: expect.any(String) });
    });

    it('sends the exact price', async () => {
      const { itemId, list } = await prices(1);
      expect(await newAdapter().updatePrices(itemId, list)).toEqual([
        { externalSkuId: list[0]!.externalSkuId, outcome: 'TAKEN', error: null },
      ]);
      const [sent] = Object.values((await mocks.marketplaceState(name)).prices);
      expect(toText(money(sent!))).toBe('19.90');
    });

    it('reports a failed batch without losing the other', async () => {
      const { itemId, list } = await prices(kit.priceBatch + 1);
      await newAdapter().fetchOrder(await create());
      await mocks.scenario(`${name}.products`, 'fail');
      const results = await newAdapter().updatePrices(itemId, list);
      expect(results).toHaveLength(kit.priceBatch + 1);
      expect(results[0]).toMatchObject({
        outcome: 'NO_ANSWER',
        error: expect.stringContaining('HTTP 500'),
      });
      expect(results.at(-1)!.error).not.toContain('HTTP 500');
      expect(await calls(kit.priceCall)).toBe(2);
    });

    it('takes the good prices of a batch with a bad one', async () => {
      const { itemId, list } = await prices(5);
      const results = await newAdapter().updatePrices(itemId, [list[4]!, ...list.slice(0, 4)]);
      const outcomes = results.map(({ outcome }) => outcome);
      // The made-up one is the first.
      expect(outcomes).toEqual(['REFUSED', 'TAKEN', 'TAKEN', 'TAKEN', 'TAKEN']);
      expect(Object.keys((await mocks.marketplaceState(name)).prices)).toHaveLength(4);
    });

    it.runIf(name === 'shopee').each(['error_inner', 'error_system_busy'])(
      'does not take %s for a refusal',
      async (error) => {
        const { itemId, list } = await prices(2);
        const adapter = newAdapter();
        await adapter.fetchOrder(await create());
        const fetched = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValueOnce(Response.json({ error, message: 'Try later.' }));
        const results = await adapter.updatePrices(itemId, list);
        fetched.mockRestore();
        expect(results.map(({ outcome }) => outcome)).toEqual(['NO_ANSWER', 'NO_ANSWER']);
      },
    );

    it.each(['rate_limited', 'fail'])('does not take %s for a refusal', async (behaviour) => {
      const { itemId, list } = await prices(2);
      await newAdapter().fetchOrder(await create());
      await mocks.scenario(`${name}.products`, behaviour);
      const results = await newAdapter().updatePrices(itemId, list);
      expect(results.map(({ outcome }) => outcome)).toEqual(['NO_ANSWER', 'NO_ANSWER']);
      expect(await calls(kit.priceCall)).toBe(1);
    });

    it('waits before each call after the first, and stops if that throws', async () => {
      const { itemId, list } = await prices(kit.priceBatch + 1);
      const between = vi.fn(async () => {
        throw new Error('stop');
      });
      await expect(newAdapter().updatePrices(itemId, list, between)).rejects.toThrow('stop');
      expect(between).toHaveBeenCalledTimes(1);
      expect(await calls(kit.priceCall)).toBe(1);
    });

    it('does not take an error that it cannot read for a refusal', async () => {
      const { itemId, list } = await prices(1);
      const adapter = newAdapter();
      // Takes a token first.
      await adapter.fetchOrder(await create());
      const body = JSON.stringify({ code: 'what is this?', error: 'what is this?', message: '' });
      const fetching = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body));
      const results = await adapter.updatePrices(itemId, list);
      expect(fetching).toHaveBeenCalledTimes(1);
      expect(results).toMatchObject([
        { outcome: 'NO_ANSWER', error: expect.stringContaining('unreadable code') },
      ]);
    });

    // Shopee answers for each SKU, so only Lazada's are sent one by one.
    it.runIf(name === 'lazada')('stops sending one by one once there is no answer', async () => {
      const { itemId, list } = await prices(5);
      await mocks.scenario('lazada.products', 'success', 2);
      await mocks.scenario('lazada.products', 'fail');
      const results = await newAdapter().updatePrices(itemId, list);
      expect(results.map(({ outcome }) => outcome)).toEqual([
        'TAKEN',
        ...Array(4).fill('NO_ANSWER'),
      ]);
      expect(await calls(kit.priceCall)).toBe(3);
    });

    it('sends nothing for no prices', async () => {
      expect(await newAdapter().updatePrices('1', [])).toEqual([]);
    });
  });

  it('knows an unknown order from any other error', async () => {
    const adapter = newAdapter();
    await expect(adapter.fetchOrder('260000000000001')).rejects.toBeInstanceOf(NotFoundError);
    const error = await adapter.fetchRefund('260000000000001').catch((failure: unknown) => failure);
    expect(error).not.toBeInstanceOf(NotFoundError);
    expect(error).toMatchObject({ name: 'MarketplaceError' });
  });

  it('publishes a listing, and returns the id of each SKU', async () => {
    const variations = ['1GB', '2GB'].flatMap((option1) =>
      ['1 Day', '2 Days'].map((option2) => ({
        sku: `NEW-${option1}-${option2}`,
        option1,
        option2,
        priceMyr: '17.20',
      })),
    );
    const { externalItemId, skus } = await newAdapter().publishListing({
      listingId: 'LISTING-1',
      options1: ['1GB', '2GB'],
      options2: ['1 Day', '2 Days'],
      title: 'Japan & Korea eSIM <5G>',
      description: 'Scan the QR code to install.',
      tier1Name: 'Data',
      tier2Name: 'Validity',
      variations,
    });
    expect(externalItemId).toMatch(/^\d+$/);
    expect(Object.keys(skus).sort()).toEqual(variations.map((each) => each.sku).sort());
    expect(new Set(Object.values(skus)).size).toBe(4);
    const { published } = await mocks.marketplaceState(name);
    expect(published[externalItemId]).toMatchObject({ title: 'Japan & Korea eSIM <5G>' });
  });

  describe('looking a listing up', () => {
    const isShopee = name === 'shopee';
    const listing = {
      listingId: 'LISTING-2',
      title: 'Japan',
      description: 'An eSIM',
      tier1Name: 'Data',
      tier2Name: 'Days',
      options1: ['1GB'],
      options2: ['1 Day', '2 Days'],
      variations: ['1 Day', '2 Days'].map((option2) => ({
        sku: `NEW-${option2}`,
        option1: '1GB',
        option2,
        priceMyr: '17.20',
      })),
    };
    const ref = {
      listingId: 'LISTING-2',
      externalItemId: null,
      skus: listing.variations.map(({ sku: each }) => each),
    };

    it('finds nothing, and then what was published, by our own references', async () => {
      const adapter = newAdapter();
      expect(await adapter.findListing(ref)).toBeNull();
      const { externalItemId, skus } = await adapter.publishListing(listing);
      const item = { externalItemId, skus, state: 'ON_SALE', duplicates: [] };
      expect(await adapter.findListing(ref)).toEqual(item);
      expect(await adapter.findListing({ ...ref, externalItemId })).toEqual(item);
      // One that is gone doesn't hide the one that is there.
      expect(await adapter.findListing({ ...ref, externalItemId: '1' })).toEqual(item);
    });

    it('finds one by its known id that a search does not show yet', async () => {
      const adapter = newAdapter();
      await mocks.marketplace(name, 'late_lookup', { late: true });
      const { externalItemId, skus } = await adapter.publishListing(listing);
      expect(await adapter.findListing(ref)).toBeNull();
      expect(await adapter.findListing({ ...ref, externalItemId })).toMatchObject({ externalItemId, skus });
    });

    it('returns the most complete of several, with all SKUs that it has', async () => {
      const adapter = newAdapter();
      const { externalItemId } = await adapter.publishListing(listing);
      const other = await mocks.marketplace(name, 'item', { id: externalItemId, copy: true });
      await mocks.marketplace(name, 'item', { id: externalItemId, skus: [ref.skus[0], 'OTHER'] });
      const found = await adapter.findListing({ ...ref, externalItemId });
      expect(found).toMatchObject({
        externalItemId: other,
        duplicates: [{ externalItemId, state: 'ON_SALE' }],
      });
      await mocks.marketplace(name, 'item', { id: other, remove: true });
      const left = await adapter.findListing(ref);
      expect(Object.keys(left!.skus).sort()).toEqual([ref.skus[0], 'OTHER'].sort());
    });

    it.each(
      isShopee
        ? [['NORMAL', 'ON_SALE'], ['UNLIST', 'OFF_SALE'], ['BANNED', 'BLOCKED']]
        : [
            ['Active', 'ON_SALE'],
            ['InActive', 'OFF_SALE'],
            ['Pending QC', 'BLOCKED'],
            ['Suspended', 'BLOCKED'],
            ['Rejected', 'BLOCKED'],
          ],
    )('reads the status %s as %s', async (status, state) => {
      const adapter = newAdapter();
      const { externalItemId } = await adapter.publishListing(listing);
      await mocks.marketplace(name, 'item', { id: externalItemId, status });
      expect(await adapter.findListing(ref)).toMatchObject({ state });
    });

    it('takes one that is gone for off sale, but only if a lookup agrees', async () => {
      const adapter = newAdapter();
      const { externalItemId } = await adapter.publishListing(listing);
      // The marketplace says that there is no such item, although there is.
      const send = globalThis.fetch;
      const wrong = isShopee
        ? { error: 'error_item_not_found', message: 'Item_id is not found.' }
        : { code: 'E0002', message: 'Product not exists' };
      const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
        /unlist_item|deactivate/.test(String(url))
          ? Promise.resolve(Response.json(wrong))
          : send(url, init),
      );
      await expect(adapter.takeOffSale(externalItemId)).rejects.toThrow(MarketplaceError);
      fetched.mockRestore();
      await mocks.marketplace(name, 'item', { id: externalItemId, remove: true });
      await adapter.takeOffSale(externalItemId);
    });

    it('does not take "the SKU exists" for a refusal', async () => {
      const adapter = newAdapter();
      const send = globalThis.fetch;
      const exists = isShopee
        ? { error: 'error_param', message: 'Duplicated item sku.' }
        : { code: '4105', message: 'BIZ_CHECK_SELLER_SKU_DUPLICATE' };
      const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
        /add_item|product.create/.test(String(url))
          ? Promise.resolve(Response.json(exists))
          : send(url, init),
      );
      const error = await adapter.publishListing(listing).catch((failure: unknown) => failure);
      fetched.mockRestore();
      expect(error).toMatchObject({ name: 'ItemExistsError' });
    });

    it('creates nothing for one that is complete', async () => {
      const adapter = newAdapter();
      await adapter.publishListing(listing);
      const found = (await adapter.findListing(ref))!;
      const { calls: before } = await mocks.marketplaceState(name);
      expect(await adapter.publishListing(listing, found)).toMatchObject({ hasSentPrices: false });
      expect((await mocks.marketplaceState(name)).calls).toEqual(before);
    });

    it('does not take an outage for a missing item, or for a refusal', async () => {
      const adapter = newAdapter();
      await adapter.fetchOrder(await create());
      await mocks.scenario(`${name}.products`, 'fail', 2);
      await expect(adapter.findListing(ref)).rejects.toThrow('HTTP 500');
      const error = await adapter.publishListing(listing).catch((failure: unknown) => failure);
      expect(error).toMatchObject({ name: 'MarketplaceError' });
    });

    it("says why a listing is refused, in the marketplace's words", async () => {
      await mocks.scenario(`${name}.products`, 'refused');
      await expect(newAdapter().publishListing(listing)).rejects.toMatchObject({
        name: 'ListingRefusedError',
        detail: expect.stringMatching(/category/i),
      });
    });
  });

  describe('refunds', () => {
    it.each([
      ['requested', 'REQUESTED'],
      ['refunded', 'REFUNDED'],
      ['rejected', 'REJECTED'],
      ['withdrawn', 'WITHDRAWN'],
    ])('reads a %s one as %s', async (state, status) => {
      const orderId = await create({ items: [{ sku: sku(), quantity: 3, price: '17.28' }] });
      const id = await mocks.marketplace(name, 'refund', { orderId, state, amount: '17.28' });
      const adapter = newAdapter();
      const refund = await adapter.fetchRefund(id);
      expect(refund).toMatchObject({ externalRefundId: id, externalOrderId: orderId, status });
      expect(refund.lines).toHaveLength(1);
      expect(refund.lines[0]).toMatchObject({ quantity: 1 });
      expect(toText(refund.lines[0]!.amountMyr)).toBe('17.28');
      const order = await adapter.fetchOrder(orderId);
      expect(order.items.map((item) => item.externalLineId)).toContain(
        refund.lines[0]!.externalLineId,
      );
    });

    it('refuses an unknown status', async () => {
      const id = await mocks.marketplace(name, 'refund', { orderId: await create(), state: 'odd' });
      await expect(newAdapter().fetchRefund(id)).rejects.toThrow('unknown');
    });

    it('lists those changed in the window, over all pages', async () => {
      const orderId = await create();
      const ids = await Promise.all(
        Array.from({ length: 101 }, () => mocks.marketplace(name, 'refund', { orderId })),
      );
      const now = Date.now();
      const from = new Date(now - 60_000);
      const found = await newAdapter().listRefundsSince(from, new Date(now + 60_000));
      expect(found.sort()).toEqual(ids.sort());
      expect(await newAdapter().listRefundsSince(new Date(now - 120_000), from)).toEqual([]);
    });
  });

  it('confirms fulfilment, and can repeat it', async () => {
    const id = await create();
    await newAdapter().confirmFulfilment(id);
    await newAdapter().confirmFulfilment(id);
  });
});

describe('Shopee client', () => {
  const adapter = () => new ShopeeAdapter(new MarketplaceTokens(db, new Clock()));

  describe('lists that change while they are read', () => {
    const DAY_S = 24 * 3600;
    const at = (seconds: number) => new Date(seconds * 1000);
    const create = () =>
      mocks.marketplace('shopee', 'create', { items: [{ sku: `SHP-${PRODUCT_CODE}` }] });
    const move = (id: string, updatedAt: number) =>
      mocks.marketplace('shopee', 'change', { id, updatedAt });
    /** `count` orders, spread evenly from `start` over `span` seconds. */
    const spread = async (count: number, start: number, span: number) => {
      const ids = await Promise.all(Array.from({ length: count }, create));
      await Promise.all(
        ids.map((id, index) => move(id, start + Math.floor((index * span) / count))),
      );
      return ids;
    };

    it.each([
      ['in a poll', 20 * 60],
      ['during a catch-up of 24 hours', DAY_S],
    ])('miss no order that stands behind the one that changed, %s', async (_, span) => {
      const now = Math.floor(Date.now() / 1000);
      // A catch-up reads a day that is long over.
      const from = now - (span === DAY_S ? 3 * DAY_S : span);
      const ids = await spread(230, from, span);
      const left = [...ids];
      const found = await adapter().listOrdersSince(at(from), at(from + span - 1), async () => {
        // The first orders change one by one, and all behind them move up in the list.
        const id = left.shift();
        if (id) await move(id, now + 60);
      });
      const moved = ids.slice(0, ids.length - left.length);
      expect(moved.length).toBeGreaterThan(0);
      const missing = ids.filter((id) => !found.includes(id));
      // Those that left are listed under their new time, which a later poll covers.
      expect(missing.filter((id) => !moved.includes(id))).toEqual([]);
      const later = await adapter().listOrdersSince(at(now), at(now + 120));
      expect(missing.filter((id) => !later.includes(id))).toEqual([]);
    });

    it('read page by page what changed within one second', async () => {
      const now = Math.floor(Date.now() / 1000);
      const ids = await spread(250, now - 50, 1);
      const found = await adapter().listOrdersSince(at(now - 600), at(now));
      expect(found.sort()).toEqual(ids.sort());
    });

    it('take one call when all fits on a page, and pause only between calls', async () => {
      await create();
      const between = vi.fn(async () => {});
      const now = Math.floor(Date.now() / 1000);
      await adapter().listOrdersSince(at(now - DAY_S), at(now + 1), between);
      const { calls } = await mocks.marketplaceState('shopee');
      expect(calls.filter((call) => call.endsWith('get_order_list'))).toHaveLength(1);
      expect(between).not.toHaveBeenCalled();
    });

    it('miss no return either', async () => {
      const orderId = await create();
      const refund = (id?: string) =>
        mocks.marketplace('shopee', 'refund', { ...(id ? { id } : { orderId }) });
      const now = Math.floor(Date.now() / 1000);
      const ids = await Promise.all(
        Array.from({ length: 130 }, async (_, index) => {
          const id = await refund();
          await mocks.marketplace('shopee', 'refund', { id, updatedAt: now - 1000 + index });
          return id;
        }),
      );
      const left = [...ids];
      const found = await adapter().listRefundsSince(at(now - 1000), at(now), async () => {
        const id = left.shift();
        if (id) await mocks.marketplace('shopee', 'refund', { id, updatedAt: now + 60 });
      });
      const moved = ids.slice(0, ids.length - left.length);
      expect(ids.filter((id) => !found.includes(id) && !moved.includes(id))).toEqual([]);
    });
  });
  const items = [{ sku: `SHP-${PRODUCT_CODE}`, quantity: 2, price: '17.28' }];

  it('reads the settlement, which is final once the order is completed', async () => {
    const id = await mocks.marketplace('shopee', 'create', { items });
    const before = await adapter().fetchSettlement(id);
    expect(before).toMatchObject({
      final: false,
      entries: [{ externalId: id, externalLineId: null, type: 'ESCROW', occurredAt: expect.any(Date) }],
    });
    expect(toText(before.entries[0]!.amountMyr)).toBe('31.10');
    await mocks.marketplace('shopee', 'change', { id, state: 'completed' });
    expect((await adapter().fetchSettlement(id)).final).toBe(true);
  });
});

describe('Lazada client', () => {
  const adapter = () => new LazadaAdapter(new MarketplaceTokens(db, new Clock()));
  const items = [{ sku: `LZD-${PRODUCT_CODE}`, quantity: 2, price: '17.28' }];
  const create = () => mocks.marketplace('lazada', 'create', { items });
  const linesOf = async () =>
    (await mocks.marketplaceState('lazada')).orders[0]!.items[0]!.lines.map((line) => line.id);

  it('reads the settlement line by line, which is final once all of it is paid out', async () => {
    const id = await create();
    const before = await adapter().fetchSettlement(id);
    expect(before.final).toBe(false);
    const [line] = await linesOf();
    expect(before.entries).toHaveLength(4);
    expect(before.entries[1]).toMatchObject({
      externalId: `${line}-2`,
      externalLineId: line,
      type: 'Commission',
      occurredAt: expect.any(Date),
    });
    expect(before.entries.map(({ amountMyr }) => toText(amountMyr))).toEqual([
      '17.28',
      '-1.73',
      '17.28',
      '-1.73',
    ]);
    await mocks.marketplace('lazada', 'change', { id, state: 'completed' });
    expect((await adapter().fetchSettlement(id)).final).toBe(true);
  });

  describe('the settlement of an old order', () => {
    const DAY_S = 24 * 60 * 60;
    const calls = async () =>
      (await mocks.marketplaceState('lazada')).calls.filter((path) => path.includes('transaction')).length;
    const createOld = (days: number) => {
      const createdAt = Math.floor(Date.now() / 1000) - days * DAY_S;
      return mocks.marketplace('lazada', 'create', { items, createdAt });
    };

    it.each([
      [0, 1],
      [178, 1],
      [180, 2],
      [400, 3],
    ])('of %i days is read until today, with %i calls', async (days, expected) => {
      const id = await createOld(days);
      await mocks.marketplace('lazada', 'refund', { orderId: id, state: 'refunded', amount: '3.00' });
      const { entries } = await adapter().fetchSettlement(id);
      expect(await calls()).toBe(expected);
      expect(entries.map(({ amountMyr }) => toText(amountMyr))).toEqual([
        '17.28',
        '-1.73',
        '17.28',
        '-1.73',
        '-3.00',
      ]);
    });

    it('is not used if one of the calls fails', async () => {
      const id = await createOld(400);
      const send = globalThis.fetch;
      let sent = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation((...args) => {
        if (String(args[0]).includes('/finance/transaction') && ++sent === 2) {
          return Promise.reject(new TypeError('mock outage'));
        }
        return send(...args);
      });
      await expect(adapter().fetchSettlement(id)).rejects.toThrow();
      expect(sent).toBe(2);
    });
  });

  it('confirms every open digital item, once', async () => {
    const id = await create();
    const [first, second] = await linesOf();
    await mocks.marketplace('lazada', 'change', { id, lineId: first, state: 'cancelled' });
    await adapter().confirmFulfilment(id);
    await adapter().confirmFulfilment(id);
    expect((await mocks.marketplaceState('lazada')).confirmed).toEqual([second]);
  });

  it('says so when an order has no digital item to confirm', async () => {
    await mocks.scenario('lazada.new_order', 'not_digital');
    const id = await create();
    await adapter().confirmFulfilment(id);
    expect(logs.warn.mock.calls.flat()).toContainEqual(expect.stringContaining('no digital item'));
    expect((await mocks.marketplaceState('lazada')).confirmed).toEqual([]);
  });

  it('is not content with an answer that leaves out an item', async () => {
    const id = await create();
    await mocks.scenario('lazada.fulfil', 'missing_result');
    await expect(adapter().confirmFulfilment(id)).rejects.toThrow('no result for an item');
    await adapter().confirmFulfilment(id);
    expect(logs.warn).not.toHaveBeenCalled();
    expect(new Set((await mocks.marketplaceState('lazada')).confirmed).size).toBe(2);
  });

  it('refunds the units of several lines separately', async () => {
    const orderId = await create();
    const id = await mocks.marketplace('lazada', 'refund', {
      orderId,
      state: 'refunded',
      quantity: 2,
      amount: '34.56',
    });
    const { lines } = await adapter().fetchRefund(id);
    expect(lines.map((line) => line.externalLineId)).toEqual(await linesOf());
    expect(lines.map(({ amountMyr }) => toText(amountMyr))).toEqual(['17.28', '17.28']);
  });
});
