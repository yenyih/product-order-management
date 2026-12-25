import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaService } from '../src/db/prisma.service.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { type Catalogue, type DraftBody, lister, seedCatalogue } from './helpers/listings.js';
import { signIn, type Staff } from './helpers/staff.js';

let testApp: TestApp;
let db: PrismaService;
let catalogue: Catalogue;
let admin: Staff;
let listings: ReturnType<typeof lister>;

beforeAll(async () => {
  testApp = await startTestApp();
  db = testApp.db;
  catalogue = await seedCatalogue(db);
  admin = await signIn(testApp.app, db);
  listings = lister(admin);
});
afterAll(() => testApp?.close());
beforeEach(() => catalogue.reset());

const GRID: [string[], number[]] = [
  ['1GB', '2GB'],
  [4, 5],
];
const grid = (over: Partial<DraftBody> = {}) => catalogue.body(...GRID, over);
/** Puts a listing on its channel without the endpoint for that. */
async function goLive(id: string) {
  await db.listing.update({ where: { id }, data: { status: 'LIVE' } });
  await db.listingVariation.updateMany({
    where: { listingId: id, removedAt: null },
    data: { active: true, publishedAt: new Date() },
  });
}
const rowsOf = (listingId: string) =>
  db.listingVariation.findMany({
    where: { listingId },
    include: { option1: true, option2: true },
    orderBy: { sku: 'asc' },
  });

describe('a new draft', () => {
  it('is stored with its options in order, and sells nothing yet', async () => {
    const draft = grid({ options1: ['2GB', '1GB'], title: ' China ' });
    const { id, version } = await listings.create(draft);
    expect(version).toBe(1);
    expect(await listings.detail(id)).toMatchObject({
      status: 'DRAFT',
      title: 'China',
      options1: ['2GB', '1GB'],
      options2: ['4 Days', '5 Days'],
      variationCount: 4,
    });
    const rows = await rowsOf(id);
    expect(rows.every(({ active, publishedAt }) => !active && publishedAt === null)).toBe(true);
    const { productCode } = catalogue.product('1GB/4d');
    expect(rows.map(({ sku }) => sku)).toContain(`SHP-${productCode}`);
    expect(await db.auditLog.findMany()).toMatchObject([
      { actorId: admin.user.id, action: 'listing.create', entity: 'Listing', entityId: id },
    ]);
  });

  it('may be empty, or break limits', async () => {
    await listings.create(grid({ options1: [], options2: [], variations: [] }));
    const { id } = await listings.create(catalogue.body(['1GB', '3GB'], [1, 30]));
    const { violations } = (await admin.post('/admin/listings/validate', catalogue.body(['1GB', '3GB'], [1, 30]))).body;
    expect(violations).toMatchObject([{ code: 'PRICE_RATIO' }]);
    expect((await listings.detail(id)).status).toBe('DRAFT');
  });

  it('gives a product another SKU in each further listing', async () => {
    const skus = async () => {
      const { id } = await listings.create(grid());
      return (await rowsOf(id)).map(({ sku }) => sku);
    };
    const first = await skus();
    expect((await skus()).sort()).toEqual(first.map((sku) => `${sku}-2`).sort());
    expect((await skus()).sort()).toEqual(first.map((sku) => `${sku}-3`).sort());
  });

  it('two at the same moment get SKUs of their own', async () => {
    const made = await Promise.all(Array.from({ length: 4 }, () => listings.create(grid())));
    expect(new Set(made.map(({ id }) => id)).size).toBe(4);
    expect(await db.listingVariation.count()).toBe(16);
  });

  it.each<[string, (draft: DraftBody) => unknown]>([
    ['an option that does not exist', (d) => ({ ...d, options1: ['1GB'] })],
    ['an option twice', (d) => ({ ...d, options2: ['4 Days', '5 Days', '4 Days'] })],
    ['a product twice', (d) => ({ ...d, variations: d.variations.map((v) => ({ ...v, productId: d.variations[0]!.productId })) })],
    ['a pair twice', (d) => ({ ...d, variations: d.variations.map((v) => ({ ...v, option1: '1GB' })) })],
    ['more than 600 variations', (d) => ({ ...d, variations: Array(601).fill(d.variations[0]) })],
    ['no title', (d) => ({ ...d, title: ' ' })],
    ['an unknown field', (d) => ({ ...d, price: '1.00' })],
    ['an unknown channel', (d) => ({ ...d, channel: 'EBAY' })],
  ])('is refused with %s', async (_, change) => {
    const { status, body } = await admin.post('/admin/listings', change(grid()) as object);
    expect([status, body.code]).toEqual([400, 'INVALID_INPUT']);
    expect(await db.listing.count()).toBe(0);
  });

  it('is refused for a product or destination that does not exist', async () => {
    const missing = '01a2a921-6049-7827-8015-1572f57df12b';
    const draft = grid();
    draft.variations[0]!.productId = missing;
    const codeOf = async (body: object) => (await admin.post('/admin/listings', body)).body.code;
    expect(await codeOf(draft)).toBe('PRODUCT_NOT_FOUND');
    expect(await codeOf({ ...grid(), destination: missing })).toBe('DESTINATION_NOT_FOUND');
    expect(await db.listing.count()).toBe(0);
  });
});

describe('saving a draft', () => {
  const save = async (id: string, change: Partial<DraftBody> & { version: number }) => {
    const { version, ...rest } = change;
    return listings.put(id, version, grid(rest));
  };

  it('refuses the second of two edits made from the same version', async () => {
    const { id } = await listings.create(grid());
    expect((await save(id, { version: 1, title: 'A' })).body).toEqual({ id, version: 2 });
    const { status, body } = await save(id, { version: 1, title: 'B' });
    expect([status, body.code]).toEqual([409, 'VERSION_CHANGED']);
    expect((await listings.detail(id)).title).toBe('A');
  });

  it('lets one of two edits at the same moment through', async () => {
    const { id } = await listings.create(grid());
    const results = await Promise.all(
      ['A', 'B', 'C'].map((title) => save(id, { version: 1, title })),
    );
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
    expect((await listings.detail(id)).version).toBe(2);
  });

  it('replaces options and variations, and lets their SKUs go', async () => {
    const { id } = await listings.create(grid());
    const next = catalogue.body(['3GB', '1GB'], [5, 6, 4]);
    expect((await listings.put(id, 1, next)).status).toBe(200);
    const detail = await listings.detail(id);
    expect([detail.options1, detail.options2]).toEqual([
      ['3GB', '1GB'],
      ['5 Days', '6 Days', '4 Days'],
    ]);
    expect(await db.listingVariation.count({ where: { listingId: id } })).toBe(6);
    expect(await db.listingOption.count({ where: { listingId: id } })).toBe(5);
    const entry = await db.auditLog.findFirstOrThrow({ where: { action: 'listing.save' } });
    expect(entry.after).toMatchObject({
      added: expect.arrayContaining([catalogue.product('3GB/6d').productCode]),
      removed: expect.arrayContaining([catalogue.product('2GB/4d').productCode]),
    });
  });

  it('can swap the places of two options, and of two products', async () => {
    const { id } = await listings.create(grid());
    const draft = grid({ options1: ['2GB', '1GB'], options2: ['5 Days', '4 Days'] });
    const [a, b] = draft.variations;
    [a!.option2, b!.option2] = [b!.option2, a!.option2];
    expect((await listings.put(id, 1, draft)).status).toBe(200);
    const detail = await listings.detail(id);
    expect(detail.options2).toEqual(['5 Days', '4 Days']);
    const swapped = detail.variations.find(
      ({ product }: { product: { id: string } }) => product.id === a!.productId,
    );
    expect(swapped.option2).toBe('5 Days');
  });

  it('keeps a variation that was published, and gives its row back with the product', async () => {
    const { id } = await listings.create(grid());
    const old = (await rowsOf(id)).find(({ productId }) => productId === catalogue.product('1GB/4d').id)!;
    await db.listingVariation.update({ where: { id: old.id }, data: { publishedAt: new Date() } });
    await listings.put(id, 1, catalogue.body(['2GB'], [5]));
    expect(await db.listingVariation.findUnique({ where: { id: old.id } })).toMatchObject({
      active: false,
      removedAt: expect.any(Date),
    });
    expect((await listings.detail(id)).variationCount).toBe(1);
    await listings.put(id, 2, grid());
    expect(await db.listingVariation.findUnique({ where: { id: old.id } })).toMatchObject({
      sku: old.sku,
      removedAt: null,
    });
    expect(await db.listingVariation.count({ where: { listingId: id } })).toBe(4);
  });

  it('uses the same number of statements for 1 variation and for 50', async () => {
    const count = async (draft: DraftBody) => {
      const { id } = await listings.create(grid());
      const { count: statements, result } = await countQueries(() => listings.put(id, 1, draft));
      expect(result.status).toBe(200);
      const created = await countQueries(() => listings.create(draft));
      return [statements, created.count];
    };
    const one = await count(catalogue.body(['1GB'], [1]));
    const days = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20];
    const many = catalogue.body(['1GB', '2GB', '3GB', 'Unlimited'], days);
    many.variations.length = 50;
    expect(await count(many)).toEqual(one);
  });

  it('is refused for a listing that does not exist', async () => {
    const { status, body } = await save('01a2a921-6049-7827-8015-1572f57df12b', { version: 1 });
    expect([status, body.code]).toEqual([404, 'LISTING_NOT_FOUND']);
    expect((await admin.get('/admin/listings/x')).status).toBe(400);
  });
});

describe('POST /admin/listings/validate', () => {
  const validate = async (draft: object) => {
    const { status, body } = await admin.post('/admin/listings/validate', draft);
    expect(status).toBe(200);
    return body;
  };
  const codes = async (draft: object) =>
    (await validate(draft)).violations.map(({ code }: { code: string }) => code);

  it('shows the figures of a draft, and saves nothing', async () => {
    const body = await validate(catalogue.body(['1GB', '3GB'], [4, 12]));
    expect(body).toEqual({
      violations: [],
      variationCount: 4,
      optionCounts: [2, 2],
      lowestMyr: '17.28',
      highestMyr: '113.88',
      ratio: '6.59',
      limits: { maxTiers: 2, maxVariations: 50, maxPriceRatio: '7' },
    });
    expect(await db.listing.count()).toBe(0);
    expect(await validate(grid({ options1: [], options2: [], variations: [] }))).toMatchObject({
      violations: [{ code: 'EMPTY' }],
      lowestMyr: null,
      highestMyr: null,
      ratio: null,
    });
  });

  it('uses the overrides of the channel', async () => {
    await admin.put('/admin/prices', {
      channel: 'SHOPEE',
      changes: [{ productId: catalogue.product('1GB/4d').id, overrideMyr: '16.00' }],
    });
    const draft = catalogue.body(['1GB', '3GB'], [4, 12]);
    expect(await validate(draft)).toMatchObject({
      lowestMyr: '16.00',
      violations: [{ code: 'PRICE_RATIO' }],
    });
    expect(await codes({ ...draft, channel: 'LAZADA' })).toEqual([]);
  });

  it('names the listing that has a product already, on this channel only', async () => {
    const { id } = await listings.create(grid({ title: 'The other' }));
    expect(await codes(grid())).toEqual([]);
    await goLive(id);
    const { violations } = await validate(catalogue.body(['1GB', '3GB'], [4, 5]));
    expect(violations).toEqual([
      {
        code: 'PRODUCT_TAKEN',
        message: '2 of these products are live in "The other"',
        productCodes: expect.arrayContaining([catalogue.product('1GB/4d').productCode]),
        listing: { id, title: 'The other' },
      },
    ]);
    expect(await codes(grid({ channel: 'LAZADA' }))).toEqual([]);
    // Not by itself.
    expect(await codes({ ...grid(), listingId: id })).toEqual([]);
  });

  it('finds what does not fit the listing', async () => {
    const { id: productId } = catalogue.product('1GB/4d');
    await db.providerProduct.update({ where: { id: productId }, data: { onSale: false } });
    expect(await codes(grid())).toEqual(['PRODUCT_OFF_SALE']);
    const elsewhere = { destination: catalogue.destinationId('SG'), productType: 'DATA_PACK' };
    const fits = catalogue.body(['1GB'], [5]);
    expect(await codes({ ...fits, ...elsewhere })).toEqual(['WRONG_DESTINATION', 'WRONG_TYPE']);
    fits.variations[0]!.option2 = '6 Days';
    expect(await codes({ ...fits, options2: ['6 Days'] })).toEqual(['LABEL_MISMATCH']);
  });

  it('wants two different names for the tiers', async () => {
    const draft = grid({ tier1Name: 'Plan', tier2Name: 'plan' });
    expect(await codes(draft)).toEqual(['EQUAL_TIER_NAMES']);
    const { id } = await listings.create(draft);
    const { status, body } = await admin.post(`/admin/listings/${id}/publish`, { version: 1 });
    expect([status, body.details[0].code]).toEqual([409, 'EQUAL_TIER_NAMES']);
  });

  it('says that the tiers are swapped instead of every label being wrong', async () => {
    const draft = grid();
    const swapped = {
      ...draft,
      tier1Name: 'Days',
      tier2Name: 'Data',
      options1: draft.options2,
      options2: draft.options1,
      variations: draft.variations.map(({ productId, option1, option2 }) => ({
        productId,
        option1: option2,
        option2: option1,
      })),
    };
    expect(await codes(swapped)).toEqual(['SWAPPED_TIERS']);
    expect(await codes({ ...draft, tier1Name: 'Days', tier2Name: 'Data' })).toEqual(['SWAPPED_TIERS']);
  });
});

describe('GET /admin/listings', () => {
  const list = async (query: object = {}, staff = admin) => {
    const { status, body } = await staff.get('/admin/listings', query);
    expect(status).toBe(200);
    return body;
  };
  const titles = async (query: object) =>
    (await list(query)).items.map(({ title }: { title: string }) => title);

  it('shows the figures of each listing, the newest first', async () => {
    const { id } = await listings.create(grid({ title: 'One' }));
    await listings.create(grid({ title: 'Two', options1: [], options2: [], variations: [] }));
    const { items, nextCursor } = await list();
    expect(nextCursor).toBeNull();
    expect(items).toMatchObject([
      { title: 'Two', variationCount: 0, optionCounts: [0, 0], lowestMyr: null, ratio: null },
      {
        id,
        channel: 'SHOPEE',
        destination: { id: catalogue.destinationId('CN'), name: 'China' },
        productType: 'DAILY_PACK',
        title: 'One',
        status: 'DRAFT',
        version: 1,
        limitBreach: false,
        variationCount: 4,
        optionCounts: [2, 2],
        lowestMyr: '17.28',
        ratio: expect.stringMatching(/^\d\.\d\d$/),
        limits: { maxTiers: 2, maxVariations: 50, maxPriceRatio: '7' },
      },
    ]);
  });

  it('filters, and reads on from a cursor', async () => {
    const { id } = await listings.create(grid({ title: 'Live 50%' }));
    await goLive(id);
    await db.listing.update({ where: { id }, data: { limitBreach: true } });
    await listings.create(grid({ title: 'Lazada', channel: 'LAZADA' }));
    await listings.create(catalogue.body(['1GB'], [3], { destination: 'SG', productType: 'DATA_PACK', title: 'Plan' }));
    expect(await titles({ channel: 'LAZADA' })).toEqual(['Lazada']);
    expect(await titles({ destination: catalogue.destinationId('SG') })).toEqual(['Plan']);
    expect(await titles({ productType: 'DATA_PACK' })).toEqual(['Plan']);
    expect(await titles({ status: 'LIVE' })).toEqual(['Live 50%']);
    expect(await titles({ search: '50%' })).toEqual(['Live 50%']);
    expect(await titles({ search: 'l%a' })).toEqual([]);
    expect(await titles({ breach: 'true' })).toEqual(['Live 50%']);
    expect(await titles({ breach: 'false' })).toEqual(['Plan', 'Lazada']);
    const first = await list({ limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(await titles({ limit: 2, cursor: first.nextCursor })).toEqual(['Live 50%']);
  });

  it('counts the prices that a live listing’s marketplace refused, or has yet to take', async () => {
    const shopee = (await listings.create(grid({ title: 'Shopee' }))).id;
    const draft = (await listings.create(grid({ title: 'Draft' }))).id;
    const website = (await listings.create(grid({ title: 'Website', channel: 'WEBSITE' }))).id;
    const lazada = (await listings.create(grid({ title: 'Lazada', channel: 'LAZADA' }))).id;
    await Promise.all([shopee, website, lazada].map(goLive));
    const setPush = (listingId: string, names: string[], data: object) =>
      db.listingVariation.updateMany({
        where: { listingId, productId: { in: names.map((name) => catalogue.product(name).id) } },
        data,
      });
    await setPush(shopee, ['1GB/4d', '2GB/4d'], { pushStatus: 'FAILED', pushError: 'Too low' });
    await setPush(shopee, ['1GB/5d'], { pushStatus: 'PENDING' });
    await setPush(shopee, ['2GB/5d'], { pushStatus: 'SYNCED' });
    // Taken out of the listing, so no buyer sees its price.
    await setPush(lazada, ['1GB/4d'], { pushStatus: 'FAILED', active: false, removedAt: new Date() });
    await setPush(lazada, ['1GB/5d', '2GB/4d', '2GB/5d'], { pushStatus: 'SYNCED' });

    const shown = Object.fromEntries(
      (await list()).items.map((each: { title: string; pushes: object }) => [each.title, each.pushes]),
    );
    expect(shown).toEqual({
      Shopee: { refused: 2, pending: 1 },
      Lazada: { refused: 0, pending: 0 },
      Website: null,
      Draft: null,
    });
    expect((await listings.detail(shopee)).pushes).toEqual({ refused: 2, pending: 1 });
    expect((await listings.detail(draft)).pushes).toBeNull();
  });

  it('uses the same number of statements for 1 listing and for many', async () => {
    await listings.create(grid());
    const one = (await countQueries(() => list())).count;
    await Promise.all([1, 2, 3].map(() => listings.create(grid())));
    expect((await countQueries(() => list())).count).toBe(one);
  });

  it('is for everyone, but only some may edit', async () => {
    const finance = await signIn(testApp.app, db, 'FINANCE');
    const { id } = await listings.create(grid());
    expect((await list({}, finance)).items).toHaveLength(1);
    expect((await finance.get(`/admin/listings/${id}`)).body.actions).toEqual([]);
    expect((await finance.post('/admin/listings', grid())).status).toBe(403);
    expect((await finance.put(`/admin/listings/${id}`)).status).toBe(403);
    expect((await finance.post('/admin/listings/validate', grid())).status).toBe(403);
  });
});

describe('GET /admin/listings/choices', () => {
  it('names the destinations and what each channel allows, to everyone', async () => {
    const finance = await signIn(testApp.app, db, 'FINANCE');
    const { status, body } = await finance.get('/admin/listings/choices');
    expect(status).toBe(200);
    expect(body).toEqual({
      destinations: ['China', 'Hong Kong & Macau', 'Singapore', 'Thailand', 'Vietnam'].map(
        (name) => ({ id: expect.any(String), name }),
      ),
      limits: {
        WEBSITE: { maxTiers: 2, maxVariations: null, maxPriceRatio: null },
        SHOPEE: { maxTiers: 2, maxVariations: 50, maxPriceRatio: '7' },
        LAZADA: { maxTiers: 2, maxVariations: 60, maxPriceRatio: null },
      },
    });
    expect(body.destinations[0].id).toBe(catalogue.destinationId('CN'));
  });

  it('shows the limits that are set now', async () => {
    await db.channelConfig.update({
      where: { channel: 'LAZADA' },
      data: { maxVariations: 40, maxPriceRatio: '6.5' },
    });
    const { limits } = (await admin.get('/admin/listings/choices')).body;
    expect(limits.LAZADA).toEqual({ maxTiers: 2, maxVariations: 40, maxPriceRatio: '6.5' });
  });
});

describe('GET /admin/products', () => {
  const list = async (query: object = {}, staff = admin) =>
    (await staff.get('/admin/products', query)).body;

  it('lists products, with their price and listing on a channel', async () => {
    const { id } = await listings.create(grid({ title: 'Mine' }));
    await goLive(id);
    const { productCode, id: productId } = catalogue.product('1GB/4d');
    const { items } = await list({ search: productCode, channel: 'SHOPEE' });
    expect(items).toEqual([
      {
        id: productId,
        productCode,
        name: expect.stringContaining('China'),
        destination: { id: catalogue.destinationId('CN'), name: 'China' },
        type: 'DAILY_PACK',
        usageDays: 4,
        dataGb: 1,
        option1: '1GB',
        option2: '4 Days',
        onSale: true,
        priceMyr: '17.28',
        listing: { id, title: 'Mine', status: 'LIVE' },
        costUsd: '2.88',
      },
    ]);
    const [plain] = (await list({ search: productCode })).items;
    expect(plain).not.toHaveProperty('priceMyr');
    expect(plain).not.toHaveProperty('listing');
  });

  it('finds those that are in no listing of a channel', async () => {
    await listings.create(grid());
    const query = { destination: catalogue.destinationId('CN'), productType: 'DAILY_PACK', limit: 100 };
    const count = async (more: object) => (await list({ ...query, ...more })).items.length;
    expect(await count({ unlisted: 'true', channel: 'SHOPEE' })).toBe(60);
    await goLive((await db.listing.findFirstOrThrow()).id);
    expect(await count({ unlisted: 'true', channel: 'SHOPEE' })).toBe(56);
    expect(await count({ unlisted: 'false', channel: 'SHOPEE' })).toBe(4);
    expect(await count({ unlisted: 'true', channel: 'LAZADA' })).toBe(60);
    const { status, body } = await admin.get('/admin/products', { unlisted: 'true' });
    expect([status, body.details[0].path]).toEqual([400, 'channel']);
  });

  it('filters by sale, and reads on from a cursor', async () => {
    const { id, productCode } = catalogue.product('1GB/4d');
    await db.providerProduct.update({ where: { id }, data: { onSale: false } });
    expect((await list({ onSale: 'false' })).items).toMatchObject([{ productCode }]);
    const first = await list({ limit: 2 });
    const second = await list({ limit: 2, cursor: first.nextCursor });
    const all = await list({ limit: 4 });
    expect([...first.items, ...second.items]).toEqual(all.items);
  });

  it('shows no cost to Operations', async () => {
    const operations = await signIn(testApp.app, db, 'OPERATIONS');
    const { id } = await listings.create(grid());
    const answers = await Promise.all([
      operations.get('/admin/products', { channel: 'SHOPEE' }),
      operations.get('/admin/listings'),
      operations.get(`/admin/listings/${id}`),
      operations.post('/admin/listings/validate', grid()),
    ]);
    for (const { status, text } of answers) {
      expect(status).toBe(200);
      expect(text).not.toMatch(/cost|netPrice|margin|"2\.88"/i);
    }
  });
});

describe('GET /v1/listings', () => {
  const read = (key: string | null = process.env.WEBSITE_API_KEY!) => {
    const request = admin.get('/v1/listings');
    return key ? request.set('x-api-key', key) : request;
  };

  it('shows live website listings in order, with prices as text and no costs', async () => {
    const website = { channel: 'WEBSITE' } as const;
    const draft = grid({ ...website, title: 'Live', options1: ['2GB', '1GB'] });
    const { id } = await listings.create(draft);
    await goLive(id);
    await listings.create(catalogue.body(['3GB'], [4], website));
    await goLive((await listings.create(catalogue.body(['3GB'], [5]))).id);
    const { status, body, text } = await read();
    expect(status).toBe(200);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toEqual({
      id,
      title: 'Live',
      description: expect.stringContaining('China'),
      destination: { code: 'CN', name: 'China', countryCodes: ['CN'] },
      productType: 'DAILY_PACK',
      tier1Name: 'Data',
      tier2Name: 'Days',
      options1: ['2GB', '1GB'],
      options2: ['4 Days', '5 Days'],
      variations: expect.any(Array),
    });
    expect(body.items[0].variations[2]).toEqual({
      sku: `WEB-${catalogue.product('1GB/4d').productCode}`,
      option1: '1GB',
      option2: '4 Days',
      priceMyr: '17.28',
    });
    expect(text).not.toMatch(/cost|netPrice|margin|usd|"2\.88"/i);
  });

  it('leaves out what is off sale, and a listing without anything left', async () => {
    const { id } = await listings.create(grid({ channel: 'WEBSITE' }));
    await goLive(id);
    const takeOff = (name: string) =>
      db.providerProduct.update({ where: { id: catalogue.product(name).id }, data: { onSale: false } });
    await takeOff('1GB/4d');
    await takeOff('2GB/4d');
    const [item] = (await read()).body.items;
    expect(item.variations).toHaveLength(2);
    expect(item.options2).toEqual(['5 Days']);
    await takeOff('1GB/5d');
    await takeOff('2GB/5d');
    expect((await read()).body.items).toEqual([]);
  });

  it('takes two statements, whatever the number of listings', async () => {
    const count = async () => (await countQueries(() => read())).count;
    expect(await count()).toBeLessThanOrEqual(2);
    await goLive((await listings.create(grid({ channel: 'WEBSITE' }))).id);
    expect(await count()).toBeLessThanOrEqual(2);
  });

  it('needs the key of the website', async () => {
    expect((await read(null)).status).toBe(401);
    expect((await read('wrong')).status).toBe(401);
  });
});
