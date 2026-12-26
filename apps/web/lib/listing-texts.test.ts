import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type {
  Figures,
  ListingRow,
  ListingStatus,
  PushStatus,
  Violation,
  ViolationCode,
} from './endpoints/listings.ts';
import * as texts from './listing-texts.ts';

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const schema = read('apps/api/prisma/schema.prisma');
const enumOf = (name: string) =>
  new RegExp(`^enum ${name} \\{([^}]*)\\}`, 'm')
    .exec(schema)![1]!
    .match(/^ {2}[A-Z_]+$/gm)!
    .map((line) => line.trim());

it('has a text for every status and type of the API', () => {
  expect(Object.keys(texts.LISTING_STATUS).sort()).toEqual(enumOf('ListingStatus').sort());
  expect(Object.keys(texts.PRODUCT_TYPES).sort()).toEqual(enumOf('ProductType').sort());
});

describe('how a listing stands at its marketplace', () => {
  const stateOf = (status: ListingStatus, marketplace: PushStatus | null) =>
    texts.marketplaceState({
      channel: 'SHOPEE',
      status,
      marketplace: marketplace && { status: marketplace, error: null, itemId: null },
    });

  it.each<[ListingStatus, PushStatus, boolean, RegExp]>([
    ['ARCHIVED', 'FAILED', true, /may still be on sale at Shopee/i],
    ['ARCHIVED', 'PENDING', true, /may still be on sale at Shopee/i],
    ['ARCHIVED', 'SYNCED', false, /off sale/i],
    ['PUBLISHING', 'FAILED', true, /may be on sale/i],
    ['PUBLISHING', 'PENDING', false, /being created/i],
    ['LIVE', 'FAILED', true, /did not take/i],
    ['LIVE', 'PENDING', false, /being told/i],
    ['LIVE', 'SYNCED', false, /in sync/i],
    ['DRAFT', 'FAILED', true, /refused/i],
  ])('%s, %s', (status, marketplace, needsStaff, text) => {
    const state = stateOf(status, marketplace)!;
    expect(state.label[0]).toMatch(text);
    expect(state.needsStaff).toBe(needsStaff);
    // Whoever is needed is told what to do, and it is never in a calm colour.
    expect(!!state.advice || !needsStaff).toBe(true);
    expect(['bad', 'warning'].includes(state.label[1])).toBe(needsStaff);
  });

  it('is nothing on the website, or before it was sent', () => {
    enumOf('ListingStatus').forEach((status) =>
      expect(stateOf(status as ListingStatus, null)).toBeUndefined(),
    );
  });
});

describe('the prices of a live listing', () => {
  const live = (change: Partial<ListingRow> = {}) => ({
    channel: 'SHOPEE' as const,
    status: 'LIVE' as const,
    marketplace: { status: 'SYNCED' as const, error: null, itemId: '1' },
    limitBreach: false,
    pushes: { refused: 0, pending: 0 },
    ...change,
  });
  const IN_SYNC = ['In sync with Shopee', 'good'];
  const REFUSED = ['Shopee did not take 2 prices', 'bad'];

  it.each<[string, Partial<ListingRow>, unknown[]]>([
    ['all taken', {}, [IN_SYNC]],
    ['two refused', { pushes: { refused: 2, pending: 0 } }, [REFUSED]],
    ['one on its way', { pushes: { refused: 0, pending: 1 } }, [['1 price on its way', 'busy']]],
    [
      'both',
      { pushes: { refused: 2, pending: 3 } },
      [REFUSED, ['3 prices on their way', 'busy']],
    ],
    // They are held back, so none is on its way, but buyers don't see them either.
    ['over a limit', { limitBreach: true, pushes: { refused: 0, pending: 3 } }, []],
    ['on the website', { channel: 'WEBSITE', marketplace: null, pushes: null }, []],
    [
      'refused, while a title is on its way',
      {
        marketplace: { status: 'PENDING', error: null, itemId: '1' },
        pushes: { refused: 2, pending: 0 },
      },
      [['Shopee is being told of a change', 'busy'], REFUSED],
    ],
  ])('%s', (_, change, badges) => {
    expect(texts.marketplaceBadges(live(change))).toEqual(badges);
  });

  it('are worth another look while they are on their way', () => {
    expect(texts.isMoving(live())).toBe(false);
    expect(texts.isMoving(live({ pushes: { refused: 1, pending: 0 } }))).toBe(false);
    expect(texts.isMoving(live({ pushes: { refused: 0, pending: 1 } }))).toBe(true);
    expect(texts.isMoving(live({ limitBreach: true, pushes: { refused: 0, pending: 1 } }))).toBe(false);
    const marketplace = { status: 'PENDING' as const, error: null, itemId: null };
    expect(texts.isMoving(live({ marketplace }))).toBe(true);
  });
});

it('never says that the website holds prices back, as it shows them at once', () => {
  expect(texts.breachText('SHOPEE')).toMatch(/Shopee.*held back/);
  expect(texts.breachText('WEBSITE')).toMatch(/the website.*at once/);
  expect(texts.breachText('WEBSITE')).not.toMatch(/held back/);
});

describe('what is in the way of publishing', () => {
  const FIGURES: Figures = {
    variationCount: 53,
    lowestMyr: '10.00',
    highestMyr: '80.00',
    ratio: '8.00',
    limits: { maxTiers: 2, maxVariations: 50, maxPriceRatio: '7' },
  };
  const textOf = (violation: Partial<Violation>) =>
    texts.violationText(
      { code: 'EMPTY', message: 'As the API says it', productCodes: [], ...violation },
      FIGURES,
      'SHOPEE',
      (code) => `<${code}>`,
    );

  it('has a sentence for every code of the API', () => {
    const domain = read('packages/domain/src/limits.ts');
    const api = read('apps/api/src/listings/listing-rules.ts');
    const inDomain = /export type LimitViolation = \{\s+code:([^;]+);/.exec(domain)![1]!;
    const inApi = /LimitViolation\['code'\]\s+\|([^;]+);/.exec(api)![1]!;
    const codes = `${inDomain} ${inApi}`.match(/[A-Z_]{4,}/g)! as ViolationCode[];
    expect(codes).toHaveLength(12);
    codes.forEach((code) => {
      const text = textOf({ code, productCodes: ['A'], listing: { id: '1', title: 'Other' } });
      expect(text).toMatch(/^[^_]+[.!?]$/);
      expect(text).not.toContain(code);
    });
  });

  it('names what to take out', () => {
    expect(textOf({ code: 'TOO_MANY_VARIATIONS' })).toBe(
      'It has 53 variations, and Shopee allows 50. Take out 3 or more.',
    );
    expect(textOf({ code: 'PRICE_RATIO', productCodes: ['low', 'high'] })).toMatch(
      /more than 7 times .* <low> and <high> \(MYR 10\.00 and MYR 80\.00\)/,
    );
    expect(textOf({ code: 'PRODUCT_OFF_SALE', productCodes: ['a', 'b', 'c'] })).toBe(
      'The provider no longer sells <a>; <b> and <c>. Take them out.',
    );
  });

  it('names the listing that has a product, and not too many products', () => {
    const listing = { id: '1', title: 'Other' };
    const productCodes = ['1', '2', '3', '4', '5', '6', '7', '8'];
    expect(textOf({ code: 'PRODUCT_TAKEN', listing, productCodes })).toBe(
      '8 products are sold in “Other” already: <1>; <2>; <3>; <4>; <5> and 3 more. ' +
        'Take them out here, or archive that listing first.',
    );
    expect(textOf({ code: 'PRODUCT_TAKEN', listing, productCodes: ['1'] })).toMatch(
      /^1 product is sold in “Other” already: <1>\. Take it out here/,
    );
  });

  it('keeps the words of the API for what is new', () => {
    expect(textOf({ code: 'NEW_ONE' as ViolationCode })).toBe('As the API says it.');
  });
});
