import { describe, expect, it } from 'vitest';
import type { CatalogueProduct, ListingDraft } from './grouping.js';
import { type ChannelLimits, DEFAULT_LIMITS, validateListing } from './limits.js';
import { money } from './money.js';

const limits: ChannelLimits = DEFAULT_LIMITS.SHOPEE;

function fixture(...prices: string[]) {
  const products = new Map<string, CatalogueProduct>();
  const variations = prices.map((price, index) => {
    const productCode = `P-${index + 1}`;
    const usageDays = index + 1;
    products.set(productCode, {
      productCode,
      destination: 'CN',
      type: 'DAILY_PACK',
      usageDays,
      dataLabel: '1GB',
      netPriceUsd: money('1'),
    });
    const option2 = usageDays === 1 ? '1 Day' : `${usageDays} Days`;
    return { productCode, option1: '1GB', option2, priceMyr: money(price) };
  });
  const listing: ListingDraft = {
    channel: 'SHOPEE',
    destination: 'CN',
    type: 'DAILY_PACK',
    title: 'Test',
    tier1Name: 'Data',
    tier2Name: 'Days',
    variations,
  };
  return { listing, products };
}

const codes = (violations: ReturnType<typeof validateListing>) => violations.map((v) => v.code);

describe('DEFAULT_LIMITS', () => {
  it('holds the platform limits', () => {
    expect(DEFAULT_LIMITS).toEqual({
      SHOPEE: { maxTiers: 2, maxVariations: 50, maxPriceRatio: money('7') },
      LAZADA: { maxTiers: 2, maxVariations: 60, maxPriceRatio: null },
      WEBSITE: { maxTiers: 2, maxVariations: null, maxPriceRatio: null },
    });
  });
});

describe('validateListing', () => {
  it('accepts a good listing', () => {
    const { listing, products } = fixture('10', '20');
    expect(validateListing(limits, listing, products)).toEqual([]);
  });

  it('EMPTY', () => {
    const { listing, products } = fixture();
    expect(codes(validateListing(limits, listing, products))).toEqual(['EMPTY']);
  });

  it('TOO_MANY_TIERS', () => {
    const { listing, products } = fixture('10');
    expect(codes(validateListing({ ...limits, maxTiers: 1 }, listing, products))).toEqual([
      'TOO_MANY_TIERS',
    ]);
  });

  it('TOO_MANY_VARIATIONS', () => {
    const { listing, products } = fixture('10', '10', '10');
    expect(validateListing({ ...limits, maxVariations: 3 }, listing, products)).toEqual([]);
    const violations = validateListing({ ...limits, maxVariations: 2 }, listing, products);
    expect(codes(violations)).toEqual(['TOO_MANY_VARIATIONS']);
    expect(violations[0]!.productCodes).toEqual(['P-1', 'P-2', 'P-3']);
  });

  it('allows a price ratio of exactly 7.00', () => {
    const { listing, products } = fixture('10.01', '70.07');
    expect(validateListing(limits, listing, products)).toEqual([]);
  });

  it('PRICE_RATIO names the lowest and highest products', () => {
    const { listing, products } = fixture('30', '70.08', '10.01', '20');
    const violations = validateListing(limits, listing, products);
    expect(codes(violations)).toEqual(['PRICE_RATIO']);
    expect(violations[0]!.productCodes).toEqual(['P-3', 'P-2']);
  });

  it('PRICE_RATIO when the lowest price is zero', () => {
    const { listing, products } = fixture('0', '1');
    expect(codes(validateListing(limits, listing, products))).toEqual(['PRICE_RATIO']);
    expect(validateListing(DEFAULT_LIMITS.LAZADA, listing, products)).toEqual([]);
  });

  it('DUPLICATE_TIER_PAIR', () => {
    const { listing, products } = fixture('10', '10');
    products.get('P-2')!.usageDays = 1;
    listing.variations[1]!.option2 = '1 Day';
    const violations = validateListing(limits, listing, products);
    expect(codes(violations)).toEqual(['DUPLICATE_TIER_PAIR']);
    expect(violations[0]!.productCodes).toEqual(['P-1', 'P-2']);
  });

  it.each([
    ['data label', { dataLabel: '2GB' }],
    ['day count', { usageDays: 9 }],
    ['destination', { destination: 'SG' }],
    ['type', { type: 'DATA_PACK' }],
  ] as const)('LABEL_MISMATCH on %s', (_name, change) => {
    const { listing, products } = fixture('10', '10');
    Object.assign(products.get('P-2')!, change);
    const violations = validateListing(limits, listing, products);
    expect(codes(violations)).toEqual(['LABEL_MISMATCH']);
    expect(violations[0]!.productCodes).toEqual(['P-2']);
  });

  it('LABEL_MISMATCH on a product missing from the map', () => {
    const { listing, products } = fixture('10');
    products.delete('P-1');
    expect(codes(validateListing(limits, listing, products))).toEqual(['LABEL_MISMATCH']);
  });

  it('returns every violation', () => {
    const { listing, products } = fixture('1', '10');
    listing.variations[1]!.option2 = '1 Day';
    const strict = { ...limits, maxTiers: 1, maxVariations: 1 };
    expect(codes(validateListing(strict, listing, products))).toEqual([
      'TOO_MANY_TIERS',
      'TOO_MANY_VARIATIONS',
      'PRICE_RATIO',
      'DUPLICATE_TIER_PAIR',
      'LABEL_MISMATCH',
    ]);
  });
});
