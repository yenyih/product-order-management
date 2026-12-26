import { describe, expect, it } from 'vitest';
import type { Limits, Listing } from './endpoints/listings.ts';
import type { OfferedProduct } from './endpoints/products.ts';
import * as grid from './listing-grid.ts';

const SHOPEE: Limits = { maxTiers: 2, maxVariations: 50, maxPriceRatio: '7' };
const WEBSITE: Limits = { maxTiers: 2, maxVariations: null, maxPriceRatio: null };

const product = (
  option1: string,
  days: number,
  priceMyr: string,
  more: Partial<OfferedProduct> = {},
): OfferedProduct => ({
  id: `${option1}/${days}`,
  productCode: `CODE-${option1}-${days}`,
  name: `${option1} for ${days}`,
  destination: { id: 'cn', name: 'China' },
  type: 'DAILY_PACK',
  usageDays: days,
  dataGb: null,
  option1,
  option2: days === 1 ? '1 Day' : `${days} Days`,
  onSale: true,
  priceMyr,
  listing: null,
  ...more,
});
const OTHER = { id: 'other', title: 'Another listing', status: 'LIVE' };
// No product for Unlimited and 10 days.
const PRODUCTS = [
  product('10GB', 1, '20.00'),
  product('10GB', 2, '40.00', { listing: OTHER }),
  product('10GB', 10, '70.00'),
  product('1GB', 1, '10.00'),
  product('1GB', 2, '15.50', { onSale: false }),
  product('1GB', 10, '30.00'),
  product('Unlimited', 1, '50.00'),
  product('Unlimited', 2, '80.00'),
];
const NONE: ReadonlySet<string> = new Set();
const shelf = grid.shelfOf(PRODUCTS, null, NONE);
const ABOUT = { destination: 'cn', productType: 'DAILY_PACK' } as const;
const build = (data: string[], days: string[]) =>
  grid.addOptions(grid.addOptions(grid.EMPTY_DRAFT, shelf, 1, data), shelf, 2, days);
const contents = (draft: grid.Draft) => grid.contentsOf(draft, shelf, ABOUT);
const chosen = (draft: grid.Draft) => [...draft.chosen].sort();
const check = (draft: grid.Draft, limits = SHOPEE) =>
  grid.checkHere('SHOPEE', contents(draft), shelf, limits);
const stored = (draft: grid.Draft, change: Partial<Listing> = {}): Listing => {
  const { destination, variations, ...rest } = contents({ ...draft, title: 'Stored' });
  return {
    ...rest,
    destination: { id: destination, name: 'China' },
    variations: variations.map(({ productId, ...options }) => ({
      ...options,
      product: { id: productId, name: productId },
    })),
    ...change,
  } as Listing;
};

describe('rows and columns', () => {
  it('come in the order of the domain rules, whatever order they are added in', () => {
    const { options1, options2 } = build(['Unlimited', '10GB', '1GB'], ['10 Days', '1 Day', '2 Days']);
    expect(options1).toEqual(['1GB', '10GB', 'Unlimited']);
    expect(options2).toEqual(['1 Day', '2 Days', '10 Days']);
  });

  it('bring every product that can be chosen, and no other', () => {
    expect(chosen(build(['1GB', '10GB'], ['1 Day', '2 Days', '10 Days']))).toEqual([
      '10GB/1',
      '10GB/10',
      '1GB/1',
      '1GB/10',
    ]);
  });

  it('can be there without a product', () => {
    const draft = grid.addOptions(grid.EMPTY_DRAFT, shelf, 1, ['1GB']);
    expect(draft.options1).toEqual(['1GB']);
    expect(chosen(draft)).toEqual([]);
  });

  it('take only their own products with them', () => {
    const draft = build(['1GB', '10GB'], ['1 Day', '10 Days']);
    const fewer = grid.removeOption(draft, shelf, 2, '10 Days');
    expect(fewer.options2).toEqual(['1 Day']);
    expect(chosen(fewer)).toEqual(['10GB/1', '1GB/1']);
    expect(chosen(grid.removeOption(draft, shelf, 1, '1GB'))).toEqual(['10GB/1', '10GB/10']);
  });

  it('keep a cell that was cleared when another option is added', () => {
    const draft = build(['1GB', '10GB'], ['1 Day']);
    const cleared = grid.toggleCell(draft, grid.cellAt(draft, shelf, '1GB', '1 Day'));
    expect(chosen(grid.addOptions(cleared, shelf, 2, ['10 Days']))).toEqual([
      '10GB/1',
      '10GB/10',
      '1GB/10',
    ]);
  });

  it('are chosen as a whole, and cleared once all of them are', () => {
    const draft = build(['1GB', '10GB'], ['1 Day', '2 Days', '10 Days']);
    const none = grid.toggleLine(draft, shelf, 1, '10GB');
    expect(chosen(none)).toEqual(['1GB/1', '1GB/10']);
    const one = grid.toggleCell(none, grid.cellAt(none, shelf, '10GB', '1 Day'));
    expect(chosen(grid.toggleLine(one, shelf, 1, '10GB'))).toEqual(chosen(draft));
    expect(chosen(grid.toggleLine(draft, shelf, 2, '10 Days'))).toEqual(['10GB/1', '1GB/1']);
  });

  it('are offered if they are not there yet, with how many products are free', () => {
    const draft = build(['1GB'], ['1 Day']);
    expect(grid.optionsToAdd(draft, shelf, 1)).toEqual([
      { label: '10GB', free: 2 },
      { label: 'Unlimited', free: 2 },
    ]);
    expect(grid.optionsToAdd(draft, shelf, 2)).toEqual([
      { label: '2 Days', free: 1 },
      { label: '10 Days', free: 2 },
    ]);
  });
});

describe('a cell', () => {
  const draft = build(['1GB', '10GB', 'Unlimited'], ['1 Day', '2 Days', '10 Days']);
  const at = (option1: string, option2: string) => grid.cellAt(draft, shelf, option1, option2);

  it('is empty without a product', () => {
    expect(at('Unlimited', '10 Days')).toEqual({ offer: null, isChosen: false });
    expect(grid.toggleCell(draft, at('Unlimited', '10 Days'))).toBe(draft);
  });

  it('names the listing that has its product, and can’t be chosen', () => {
    const taken = at('10GB', '2 Days');
    expect(taken.offer).toMatchObject({ takenBy: OTHER, canChoose: false });
    expect(grid.toggleCell(draft, taken)).toBe(draft);
    expect(grid.takersIn(draft, shelf)).toEqual([OTHER]);
  });

  it('can’t be chosen if its product is off sale', () => {
    expect(at('1GB', '2 Days').offer).toMatchObject({ onSale: false, canChoose: false });
  });

  it('is free for the listing that has it, and stays if that sells it off sale', () => {
    const own = grid.shelfOf(PRODUCTS, OTHER.id, new Set(['1GB/2']));
    expect(own.byId.get('10GB/2')).toMatchObject({ takenBy: null, canChoose: true });
    expect(own.byId.get('1GB/2')).toMatchObject({ onSale: false, canChoose: true });
  });

  it('can be cleared if its product was taken meanwhile', () => {
    const later = grid.shelfOf(
      PRODUCTS.map((each) => ({ ...each, listing: OTHER })),
      null,
      NONE,
    );
    const cell = grid.cellAt(draft, later, '1GB', '1 Day');
    expect(cell).toMatchObject({ isChosen: true, offer: { canChoose: false } });
    const cleared = grid.toggleCell(draft, cell);
    expect(cleared.chosen.has('1GB/1')).toBe(false);
    expect(grid.toggleCell(cleared, grid.cellAt(cleared, later, '1GB', '1 Day'))).toBe(cleared);
  });

  it('takes the first free product if several fit, and shows the chosen one', () => {
    const two = grid.shelfOf(
      [
        product('1GB', 1, '1.00', { id: 'a', listing: OTHER }),
        product('1GB', 1, '2.00', { id: 'b' }),
        product('1GB', 1, '3.00', { id: 'c' }),
      ],
      null,
      NONE,
    );
    const added = grid.addOptions({ ...grid.EMPTY_DRAFT, options2: ['1 Day'] }, two, 1, ['1GB']);
    expect(chosen(added)).toEqual(['b']);
    const third = { ...added, chosen: new Set(['c']) };
    expect(grid.cellAt(third, two, '1GB', '1 Day').offer!.id).toBe('c');
  });
});

describe('what is stored', () => {
  const draft = build(['1GB', '10GB'], ['1 Day', '10 Days']);

  it('is unchanged by opening it, or by another order', () => {
    const listing = stored(draft, { options1: ['10GB', '1GB'] });
    listing.variations.reverse();
    const opened = grid.draftOf(listing, shelf);
    expect(opened.options1).toEqual(['1GB', '10GB']);
    expect(grid.keyOf(contents(opened))).toBe(grid.keyOf(grid.storedContents(listing)));
    expect(grid.storedContents(listing).options1).toEqual(['10GB', '1GB']);
  });

  it.each<[string, (draft: grid.Draft) => grid.Draft]>([
    ['the title', (d) => ({ ...d, title: 'New' })],
    ['a tier name', (d) => ({ ...d, tier1Name: 'GB' })],
    ['a cell', (d) => grid.toggleLine(d, shelf, 1, '1GB')],
    ['an empty option', (d) => ({ ...d, options1: [...d.options1, 'Unlimited'] })],
  ])('differs after a change of %s', (_, change) => {
    const opened = grid.draftOf(stored(draft), shelf);
    expect(grid.keyOf(contents(change(opened)))).not.toBe(grid.keyOf(contents(opened)));
  });

  it('counts spaces around the title for nothing, as the API does', () => {
    expect(contents({ ...draft, title: ' A ' }).title).toBe('A');
  });

  it('leaves out products of another destination, and names them', () => {
    const listing = stored(draft);
    listing.variations.push({
      option1: '1GB',
      option2: '1 Day',
      product: { id: 'th', name: 'Thailand 1GB' },
    } as Listing['variations'][number]);
    expect(grid.strangersOf(listing, shelf)).toEqual(['Thailand 1GB']);
    expect(contents(grid.draftOf(listing, shelf)).variations).toHaveLength(4);
  });
});

describe('the meters', () => {
  it('follow the prices, as text', () => {
    const { violations, ...figures } = check(build(['1GB', '10GB'], ['1 Day', '10 Days']));
    expect(violations).toEqual([]);
    expect(figures).toEqual({
      variationCount: 4,
      lowestMyr: '10.00',
      highestMyr: '70.00',
      ratio: '7.00',
      limits: SHOPEE,
    });
    // Exactly the limit is allowed.
    expect(grid.ratioReading(figures)).toEqual({
      text: '7.00× of 7×',
      percent: '100.0',
      isOver: false,
    });
  });

  it('say that it is too much', () => {
    const all = check(build(['1GB', 'Unlimited'], ['1 Day', '2 Days']));
    expect(all.violations).toMatchObject([
      { code: 'PRICE_RATIO', productCodes: ['CODE-1GB-1', 'CODE-Unlimited-2'] },
    ]);
    expect(grid.ratioReading(all)).toEqual({ text: '8.00× of 7×', percent: '100', isOver: true });
    const many = check(build(['1GB', '10GB'], ['1 Day']), { ...SHOPEE, maxVariations: 1 });
    expect(many.violations).toMatchObject([{ code: 'TOO_MANY_VARIATIONS' }]);
    expect(grid.variationsReading(many)).toEqual({
      text: '2 of 1',
      percent: '100',
      isOver: true,
    });
  });

  it('do not round a ratio down to the limit', () => {
    const figures = {
      variationCount: 2,
      lowestMyr: '10.00',
      highestMyr: '70.04',
      ratio: '7.00',
      limits: SHOPEE,
    };
    expect(grid.ratioReading(figures)).toMatchObject({ text: 'just over 7×', isOver: true });
  });

  it('stand at nothing for an empty draft', () => {
    const empty = check(grid.EMPTY_DRAFT);
    expect(empty.violations).toMatchObject([{ code: 'EMPTY' }]);
    expect(empty).toMatchObject({ variationCount: 0, lowestMyr: null, ratio: null });
    expect(grid.ratioReading(empty)).toMatchObject({ percent: '0', isOver: false });
  });

  it('have no end without a limit', () => {
    const free = check(build(['1GB', 'Unlimited'], ['1 Day', '2 Days']), WEBSITE);
    expect(free.violations).toEqual([]);
    expect(grid.ratioReading(free)).toEqual({
      text: '8.00×, without a limit',
      percent: null,
      isOver: false,
    });
    expect(grid.variationsReading(free).text).toBe('3, without a limit');
    expect(grid.tiersReading(free).text).toBe('2 of 2');
  });

  it('name what sells at a price', () => {
    const all = contents(build(['1GB', '10GB'], ['1 Day', '10 Days']));
    expect(grid.nameAt(all, shelf, '70.00')).toBe('10GB, 10 Days');
    expect(grid.nameAt(all, shelf, '1.00')).toBeUndefined();
  });

  it('are out of date once the API sees another price, or a product as taken', () => {
    const here = check(build(['1GB'], ['1 Day']));
    expect(grid.isOutdated(shelf, here, here)).toBe(false);
    expect(grid.isOutdated(shelf, here, { ...here, lowestMyr: '9.00' })).toBe(true);
    const taken = (productCode: string) => ({
      ...here,
      violations: [{ code: 'PRODUCT_TAKEN' as const, message: '', productCodes: [productCode] }],
    });
    expect(grid.isOutdated(shelf, here, taken('CODE-1GB-1'))).toBe(true);
    // The grid shows that one as taken already.
    expect(grid.isOutdated(shelf, here, taken('CODE-10GB-2'))).toBe(false);
  });

  it('are out of date once the API no longer sees a product as taken', () => {
    const chosen = new Set(['10GB/2', '10GB/1']);
    const here = check({ ...build(['10GB'], ['1 Day', '2 Days']), chosen });
    expect(grid.isOutdated(shelf, here, here)).toBe(false);
    expect(grid.isOutdated(shelf, here, { ...here, violations: [] })).toBe(true);
  });
});

describe('what the grid says before the API has answered', () => {
  const draft = (...ids: string[]) => ({
    ...build(['1GB', '10GB'], ['1 Day', '2 Days']),
    chosen: new Set(ids),
  });

  it('names products that were taken or went off sale, in the order of the API', () => {
    expect(check(draft('10GB/1', '10GB/2', '1GB/2')).violations).toMatchObject([
      { code: 'PRODUCT_OFF_SALE', productCodes: ['CODE-1GB-2'] },
      {
        code: 'PRODUCT_TAKEN',
        productCodes: ['CODE-10GB-2'],
        listing: { id: 'other', title: 'Another listing' },
      },
    ]);
  });

  it('has one reason for each listing that took some', () => {
    const third = { id: 'third', title: 'Third', status: 'LIVE' };
    const taken = grid.shelfOf(
      [
        product('1GB', 1, '10.00', { listing: OTHER }),
        product('1GB', 2, '10.00', { listing: third }),
        product('1GB', 3, '10.00', { listing: OTHER }),
      ],
      null,
      NONE,
    );
    const all = { ...grid.EMPTY_DRAFT, chosen: new Set(['1GB/1', '1GB/2', '1GB/3']) };
    const { violations } = grid.checkHere('SHOPEE', grid.contentsOf(all, taken, ABOUT), taken, SHOPEE);
    expect(violations).toMatchObject([
      { listing: { id: 'other' }, productCodes: ['CODE-1GB-1', 'CODE-1GB-3'] },
      { listing: { id: 'third' }, productCodes: ['CODE-1GB-2'] },
    ]);
  });

  it('lets a live listing keep what it sells already', () => {
    const sold = grid.shelfOf(PRODUCTS, 'other', new Set(['1GB/2']));
    const mine = grid.contentsOf(draft('10GB/2', '1GB/2'), sold, ABOUT);
    expect(grid.checkHere('SHOPEE', mine, sold, SHOPEE).violations).toEqual([]);
  });
});

describe('the keyboard', () => {
  const go = (key: string, row: number, column: number, ctrlKey = false) =>
    grid.move({ row, column }, { key, ctrlKey }, 4, 30);

  it.each<[string, number, number, boolean, number, number]>([
    ['ArrowRight', 0, 0, false, 0, 1],
    ['ArrowRight', 0, 29, false, 0, 29],
    ['ArrowDown', 3, 5, false, 3, 5],
    ['ArrowUp', 0, 5, false, -1, 5],
    ['ArrowLeft', 2, 0, false, 2, -1],
    ['Home', 2, 9, false, 2, 0],
    ['End', 2, 9, false, 2, 29],
    ['Home', 2, 9, true, 0, 0],
    ['End', 0, 0, true, 3, 29],
    // The corner is no place.
    ['ArrowLeft', -1, 0, false, -1, 0],
  ])('%s from %i, %i (Ctrl %s)', (key, row, column, ctrlKey, toRow, toColumn) => {
    expect(go(key, row, column, ctrlKey)).toEqual({ row: toRow, column: toColumn });
  });

  it('leaves other keys alone', () => {
    expect(go('Tab', 0, 0)).toBeUndefined();
    expect(go('constructor', 0, 0)).toBeUndefined();
  });

  it('stays inside a grid that has become smaller', () => {
    expect(grid.inside({ row: 3, column: 9 }, 2, 5)).toEqual({ row: 1, column: 4 });
    expect(grid.inside({ row: 0, column: 0 }, 0, 5)).toEqual({ row: -1, column: 0 });
    expect(grid.inside({ row: 0, column: 0 }, 2, 0)).toEqual({ row: 0, column: -1 });
  });
});

