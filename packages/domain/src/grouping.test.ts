import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type CatalogueProduct,
  buildListings,
  compareDataLabels,
  compareDayLabels,
  dayText,
  parseCatalogue,
} from './grouping.js';
import { type Channel, DEFAULT_LIMITS, validateListing } from './limits.js';
import { money, toText } from './money.js';

const json: unknown = JSON.parse(
  readFileSync(new URL('../../../data/provider-products.json', import.meta.url), 'utf8'),
);
const products = parseCatalogue(json);
const byCode = new Map(products.map((p) => [p.productCode, p]));
const rule = { markup: money('1.5'), usdMyrRate: money('4.00') };
const channels = ['SHOPEE', 'LAZADA', 'WEBSITE'] as const;

const listingsFor = (channel: Channel) => buildListings(channel, products, rule);

function find(channel: Channel, title: string) {
  const listing = listingsFor(channel).find((l) => l.title === title);
  if (!listing) throw new Error(`No listing titled ${title}`);
  return listing;
}

type Listing = ReturnType<typeof find>;
const prices = (l: Listing) => l.variations.map((v) => v.priceMyr).sort((a, b) => a.comparedTo(b));
const min = (l: Listing) => toText(prices(l)[0]!);
const max = (l: Listing) => toText(prices(l).at(-1)!);

const raw = (over: Record<string, unknown> = {}) => ({
  productCode: 'P-1',
  productType: 'DAILY_PACK',
  countryCodeList: ['CN'],
  netPrice: 2.88,
  usagePeriod: 4,
  highSpeed: '1GB',
  ruleDesc: '1GB high-speed data per day, then reduced speed',
  ...over,
});
const parse = (...list: unknown[]) => parseCatalogue({ code: '0000', data: { list } });

describe('the order of options', () => {
  it('goes by size, with Unlimited last', () => {
    const labels = ['Unlimited', '10GB', '2GB', '100GB', '1GB'];
    expect(labels.sort(compareDataLabels)).toEqual(['1GB', '2GB', '10GB', '100GB', 'Unlimited']);
  });

  it('goes by the number of days', () => {
    const labels = [30, 2, 10, 1].map(dayText);
    expect(labels.sort(compareDayLabels)).toEqual(['1 Day', '2 Days', '10 Days', '30 Days']);
  });

  it('puts labels without a number last', () => {
    expect(['Any', '3GB', '1GB'].sort(compareDataLabels)).toEqual(['1GB', '3GB', 'Any']);
    expect(['Any', '3 Days'].sort(compareDayLabels)).toEqual(['3 Days', 'Any']);
  });
});

describe('parseCatalogue', () => {
  it('reads all 570 products', () => {
    expect(products).toHaveLength(570);
  });

  it('converts a product', () => {
    const [product] = parse(raw());
    expect(product).toEqual({
      productCode: 'P-1',
      destination: 'CN',
      type: 'DAILY_PACK',
      usageDays: 4,
      dataLabel: '1GB',
      netPriceUsd: money('2.88'),
    });
  });

  it('takes HK and MO in either order', () => {
    for (const countryCodeList of [
      ['HK', 'MO'],
      ['MO', 'HK'],
    ]) {
      expect(parse(raw({ countryCodeList }))[0]!.destination).toBe('HK_MO');
    }
  });

  it('labels a data plan by its total', () => {
    const [product] = parse(
      raw({ productType: 'DATA_PACK', highSpeed: undefined, dataTotal: 10, dataUnit: 'GB' }),
    );
    expect(product!.dataLabel).toBe('10GB');
  });

  it('labels a day pass Unlimited only when its description says so', () => {
    const [product] = parse(raw({ highSpeed: undefined, ruleDesc: 'Unlimited data every day' }));
    expect(product!.dataLabel).toBe('Unlimited');
  });

  it.each([
    ['unknown country set', { countryCodeList: ['JP'] }],
    ['unknown country set', { countryCodeList: ['HK'] }],
    ['unknown country set', { countryCodeList: undefined }],
    ['unknown product type', { productType: 'VOICE_PACK' }],
    ['missing usagePeriod', { usagePeriod: undefined }],
    ['zero usagePeriod', { usagePeriod: 0 }],
    ['fractional usagePeriod', { usagePeriod: 1.5 }],
    ['missing netPrice', { netPrice: undefined }],
    ['zero netPrice', { netPrice: 0 }],
    ['negative netPrice', { netPrice: -1 }],
    ['day pass with no allowance', { highSpeed: undefined }],
    ['data plan with no total', { productType: 'DATA_PACK', dataUnit: 'GB' }],
    ['data plan with no unit', { productType: 'DATA_PACK', dataTotal: 10 }],
  ])('rejects %s, naming the product', (_name, over) => {
    expect(() => parse(raw(over))).toThrow(/P-1/);
  });

  it('rejects a duplicate productCode', () => {
    expect(() => parse(raw(), raw())).toThrow(/P-1.*duplicate/i);
  });

  it('rejects a missing productCode', () => {
    expect(() => parse(raw({ productCode: undefined }))).toThrow(/productCode/);
  });

  it('rejects a response with no product list', () => {
    expect(() => parseCatalogue({ code: '5000' })).toThrow(/data\.list/);
  });
});

describe('buildListings', () => {
  it.each([
    ['SHOPEE', 35],
    ['LAZADA', 12],
    ['WEBSITE', 10],
  ] as const)('%s: %i listings cover all 570 once', (channel, count) => {
    const listings = listingsFor(channel);
    const codes = listings.flatMap((l) => l.variations.map((v) => v.productCode));
    expect(listings).toHaveLength(count);
    expect(codes).toHaveLength(570);
    expect(new Set(codes).size).toBe(570);
    expect(listings.flatMap((l) => validateListing(DEFAULT_LIMITS[channel], l, byCode))).toEqual(
      [],
    );
  });

  it.each(channels)('%s: titles are unique', (channel) => {
    const titles = listingsFor(channel).map((l) => l.title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it('matches the brief for China 4–12 days', () => {
    const l = find('SHOPEE', 'China Daily 1GB/2GB/3GB, 4–12 Days');
    expect([l.variations.length, min(l), max(l)]).toEqual([24, '17.28', '113.88']);
    expect(l).toMatchObject({
      channel: 'SHOPEE',
      destination: 'CN',
      type: 'DAILY_PACK',
      tier1Name: 'Data',
      tier2Name: 'Days',
    });
  });

  it('uses the titles of the spec', () => {
    const titles = listingsFor('SHOPEE').map((l) => l.title);
    expect(titles).toEqual(
      expect.arrayContaining([
        'China Unlimited Data, 1–7 Days',
        'China Data Plan 1–5GB, 3–30 Days',
        'China Data Plan 10–50GB, 3–30 Days',
        'Hong Kong & Macau Daily 100GB, 1–7 Days',
      ]),
    );
    expect(find('WEBSITE', 'China Daily eSIM, 1–30 Days').variations).toHaveLength(60);
    expect(find('LAZADA', 'China Data Plan 1–50GB, 3–30 Days').variations).toHaveLength(42);
  });

  it('never calls 100GB unlimited', () => {
    const hongKong = channels.flatMap(listingsFor).filter((l) => l.destination === 'HK_MO');
    const text = hongKong.flatMap((l) => [l.title, ...l.variations.map((v) => v.option1)]).join();
    expect(text).toContain('100GB');
    expect(text).not.toMatch(/unlimited/i);
  });

  it('orders by data size with Unlimited last, then by days', () => {
    const { variations } = find('WEBSITE', 'China Daily eSIM, 1–30 Days');
    expect([...new Set(variations.map((v) => v.option1))]).toEqual([
      '1GB',
      '2GB',
      '3GB',
      'Unlimited',
    ]);
    expect(variations.slice(0, 3).map((v) => v.option2)).toEqual(['1 Day', '2 Days', '3 Days']);
    expect(variations[14]!.option2).toBe('30 Days');
  });

  it('orders 5GB before 10GB', () => {
    const { variations } = find('WEBSITE', 'China Data Plan 1–50GB, 3–30 Days');
    expect([...new Set(variations.map((v) => v.option1))]).toEqual(
      ['1', '3', '5', '10', '20', '30', '50'].map((n) => `${n}GB`),
    );
  });

  it('matches the Shopee price ratios of spec section 4.2', () => {
    // Columns: CN, HK_MO, SG, TH, VN. Rows are in preset order for each destination.
    const daily = [
      ['4.49', '4.77', '5.36', '5.36', '4.73'],
      ['6.59', '6.16', '6.34', '6.34', '6.24'],
      ['4.74', '4.83', '4.70', '4.70', '4.74'],
      ['5.99', '5.58', '5.31', '5.31', '4.50'],
      ['3.75', '3.63', '3.75', '3.75', '3.53'],
    ];
    const data = [
      ['4.30', '5.21', '3.04', '3.04', '5.02'],
      ['5.25', '5.52', '5.71', '5.71', '5.61'],
    ];
    const listings = listingsFor('SHOPEE');
    (['CN', 'HK_MO', 'SG', 'TH', 'VN'] as const).forEach((destination, column) => {
      const ratios = listings
        .filter((l) => l.destination === destination)
        .map((l) => prices(l).at(-1)!.dividedBy(prices(l)[0]!).toFixed(2));
      expect(ratios, destination).toEqual([...daily, ...data].map((row) => row[column]));
    });
  });

  const product = (over: Partial<CatalogueProduct>): CatalogueProduct => ({
    productCode: 'P-1',
    destination: 'CN',
    type: 'DAILY_PACK',
    usageDays: 4,
    dataLabel: '1GB',
    netPriceUsd: money('2.88'),
    ...over,
  });

  it('builds only the listings that have products', () => {
    const listings = buildListings('SHOPEE', [product({})], rule);
    expect(listings.map((l) => l.title)).toEqual(['China Daily 1GB/2GB/3GB, 4–12 Days']);
  });

  it.each(channels)('%s: throws for a product no preset takes', (channel) => {
    expect(() => buildListings(channel, [product({ usageDays: 45 })], rule)).toThrow(/P-1/);
    expect(() => buildListings(channel, [product({ dataLabel: '5GB' })], rule)).toThrow(/P-1/);
  });
});
