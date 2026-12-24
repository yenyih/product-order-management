import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { money } from './money.js';
import { splitCatalogue } from './provider-catalogue.js';

const catalogue: unknown = JSON.parse(
  readFileSync(new URL('../../../data/provider-products.json', import.meta.url), 'utf8'),
);

const raw = (over: Record<string, unknown> = {}) => ({
  productCode: 'P-1',
  productType: 'DAILY_PACK',
  countryCodeList: ['CN'],
  netPrice: 2.88,
  usagePeriod: 4,
  validityPeriod: 60,
  highSpeed: '1GB',
  ...over,
});
const split = (...list: unknown[]) => splitCatalogue({ data: { list } });

describe('splitCatalogue', () => {
  it('accepts all 570 products', () => {
    const { products, rejected } = splitCatalogue(catalogue);
    expect(products).toHaveLength(570);
    expect(rejected).toEqual([]);
  });

  it('converts a product and keeps the row as received', () => {
    const row = raw({ cardType: 'ab2' });
    expect(split(row).products).toEqual([
      {
        productCode: 'P-1',
        destination: 'CN',
        type: 'DAILY_PACK',
        netPriceUsd: money('2.88'),
        usageDays: 4,
        validityDays: 60,
        dataGb: 1,
        isUnlimited: false,
        cardType: 'ab2',
        raw: row,
      },
    ]);
  });

  it('gives unlimited no size, and leaves a missing card type out', () => {
    const [product] = split(
      raw({ highSpeed: undefined, ruleDesc: 'Unlimited data' }),
    ).products;
    expect(product).toMatchObject({ dataGb: null, isUnlimited: true });
    expect(product).not.toHaveProperty('cardType');
  });

  it('does not call 100GB a day unlimited', () => {
    const [product] = split(raw({ countryCodeList: ['HK', 'MO'], highSpeed: '100GB' })).products;
    expect(product).toMatchObject({ destination: 'HK_MO', dataGb: 100, isUnlimited: false });
  });

  it('rejects malformed rows and carries on', () => {
    const { products, rejected } = split(
      raw({ productCode: 'BAD-PRICE', netPrice: '2.88' }),
      raw({ productCode: 'NO-VALIDITY', validityPeriod: undefined }),
      raw({ productCode: 'MEGABYTES', highSpeed: '500MB' }),
      raw({ productCode: undefined }),
      null,
      raw(),
    );
    expect(products.map((p) => p.productCode)).toEqual(['P-1']);
    expect(rejected).toEqual([
      { productCode: 'BAD-PRICE', reason: expect.stringContaining('netPrice') },
      { productCode: 'NO-VALIDITY', reason: expect.stringContaining('validityPeriod') },
      { productCode: 'MEGABYTES', reason: expect.stringContaining('GB') },
      { productCode: null, reason: expect.stringContaining('productCode') },
      { productCode: null, reason: expect.stringContaining('productCode') },
    ]);
  });

  it.each([10.645, 0.004])('rejects a price of %s instead of rounding it', (netPrice) => {
    expect(split(raw({ netPrice }))).toEqual({
      products: [],
      rejected: [{ productCode: 'P-1', reason: 'Product P-1: netPrice has more than 2 decimals' }],
    });
  });

  it('keeps a price with 2 decimals, up to the largest we can store', () => {
    const { products, rejected } = split(
      raw({ netPrice: 10.64 }),
      raw({ productCode: 'P-2', netPrice: 9999999999.99 }),
    );
    expect(products.map((p) => p.netPriceUsd)).toEqual([money('10.64'), money('9999999999.99')]);
    expect(rejected).toEqual([]);
  });

  it('rejects a price too large to store, so it cannot fail the whole sync', () => {
    expect(split(raw({ netPrice: 10_000_000_000 }))).toEqual({
      products: [],
      rejected: [{ productCode: 'P-1', reason: 'Product P-1: netPrice is too large' }],
    });
  });

  it('rejects every row of a repeated code, as they may disagree', () => {
    const { products, rejected } = split(raw(), raw({ netPrice: 3 }), raw({ productCode: 'P-2' }));
    expect(products.map((p) => p.productCode)).toEqual(['P-2']);
    expect(rejected).toEqual([
      { productCode: 'P-1', reason: 'Product P-1: duplicate productCode' },
    ]);
  });

  it('throws when the response is not a product list', () => {
    expect(() => splitCatalogue({ code: '9999' })).toThrow('data.list');
  });
});
