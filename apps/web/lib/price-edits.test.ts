import { describe, expect, it } from 'vitest';
import type { PriceRow } from './endpoints/prices.ts';
import * as edits from './price-edits.ts';

const row = (overrideMyr: string | null, change: Partial<PriceRow> = {}) =>
  ({
    id: 'p1',
    productId: 'p1',
    productCode: 'A-1',
    name: 'One',
    defaultMyr: '17.28',
    overrideMyr,
    ...change,
  }) as PriceRow;
const typed = (from: PriceRow, text: string) => edits.typeIn({}, from, text);

describe('what counts as a change', () => {
  it.each([
    ['a first override', null, '18', true],
    ['another one', '18.00', '18.5', true],
    ['the same one', '18.00', '18.00', false],
    ['the same one, written shorter', '18.50', '18.5', false],
    ['the same one, with zeros in front', '18.50', '018.5', false],
    ['nothing where there is no override', null, '', false],
    // The default may change later, and an override stays.
    ['an override that equals the default', null, '17.28', true],
  ])('%s', (_, before, text, isChange) => {
    const all = typed(row(before), text);
    expect(edits.changesOf(all).length).toBe(isChange ? 1 : 0);
    expect(edits.isPending(all)).toBe(isChange);
  });

  it('sends the text as it was typed, and null for an override that is removed', () => {
    expect(edits.changesOf(typed(row(null), '18.5'))).toEqual([
      { productId: 'p1', overrideMyr: '18.5' },
    ]);
    expect(edits.changesOf(edits.remove({}, row('18.00')))).toEqual([
      { productId: 'p1', overrideMyr: null },
    ]);
  });

  it('keeps those of other pages, in the order they were made', () => {
    const other = row(null, { id: 'p2', productId: 'p2' });
    const all = edits.typeIn(typed(row(null), '18'), other, '19');
    expect(edits.changesOf(all).map(({ productId }) => productId)).toEqual(['p1', 'p2']);
    expect(edits.changesOf(edits.undo(all, 'p1')).map(({ productId }) => productId)).toEqual(['p2']);
  });
});

describe('what cannot be saved', () => {
  it.each(['x', '1.234', '-1', '0', '0.00', '100000', '1,000', '1e3', ' '])('%j', (text) => {
    const all = typed(row(null), text);
    expect(edits.problemOf(all.p1!)).toMatch(/0\.01 to 99999\.99/);
    expect(edits.isPending(all)).toBe(true);
    expect(edits.changesOf(all)).toEqual([]);
    expect(edits.problems(all)).toHaveLength(1);
  });

  it('is an empty field where there is an override, as that is removed with a button', () => {
    expect(edits.problemOf(typed(row('18.00'), '').p1!)).toMatch(/Remove/);
  });

  it.each(['0.01', '99999.99', '17.2'])('but not %s', (text) => {
    expect(edits.problemOf(typed(row(null), text).p1!)).toBeUndefined();
  });
});

describe('what someone else did meanwhile', () => {
  const mine = typed(row('18.00'), '20').p1!;
  it('is said if the override is another one now', () => {
    expect(edits.isOvertaken(mine, row('19.00'))).toBe(true);
    expect(edits.isOvertaken(mine, row(null))).toBe(true);
  });
  it('is not if it is as before, or what was sent', () => {
    expect(edits.isOvertaken(mine, row('18.00'))).toBe(false);
    expect(edits.isOvertaken(mine, row('20.00'))).toBe(false);
  });
});

it.each([
  ['4.1', '4.10', true],
  ['4', '4.0', true],
  ['4.1', '4.2', false],
  ['', '', true],
  ['', '4', false],
  ['x', 'x', true],
  ['4.', '4', false],
])('%j and %j are the same number: %s', (a, b, isSame) => {
  expect(edits.isSameNumber(a, b)).toBe(isSame);
});

it('the price that buyers will see', () => {
  expect(edits.nextPrice(typed(row(null), '18.5').p1!)).toBe('18.50');
  expect(edits.nextPrice(edits.remove({}, row('18.00')).p1!)).toBe('17.28');
  expect(edits.nextPrice(typed(row(null), 'x').p1!)).toBeUndefined();
});
