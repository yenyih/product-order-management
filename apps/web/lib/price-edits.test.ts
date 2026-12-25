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
    readAt: 1,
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
    expect(edits.standingOf(all.p1!).problem).toMatch(/0\.01 to 99999\.99/);
    expect(edits.isPending(all)).toBe(true);
    expect(edits.changesOf(all)).toEqual([]);
    expect(edits.pendingOf(all)).toHaveLength(1);
  });

  it('is an empty field where there is an override, as that is removed with a button', () => {
    expect(edits.standingOf(typed(row('18.00'), '').p1!).problem).toMatch(/Remove/);
  });

  it.each(['0.01', '99999.99', '17.2'])('but not %s', (text) => {
    expect(edits.standingOf(typed(row(null), text).p1!).problem).toBeUndefined();
  });
});

/** The same product, read again later. */
const later = (overrideMyr: string | null, readAt = 2) => row(overrideMyr, { readAt });

describe('what counts as a change once the row was read again', () => {
  it('an override is removed that was saved, though the answer was lost', () => {
    const saved = edits.withRead(typed(row(null), '61'), [later('61.00')]);
    expect(edits.changesOf(saved)).toEqual([]);
    expect(edits.isPending(saved)).toBe(false);
    const removed = edits.remove(saved, later('61.00'));
    expect(edits.changesOf(removed)).toEqual([{ productId: 'p1', overrideMyr: null }]);
    expect(edits.pendingOf(removed)).toHaveLength(1);
    // It was their own.
    expect(edits.standingOf(removed.p1!).isOvertaken).toBe(false);
  });

  it('the price from before is typed to keep it, after a colleague has set another', () => {
    const read = edits.withRead(typed(row('18.00'), '20'), [later('19.00')]);
    const kept = edits.typeIn(read, later('19.00'), '18');
    expect(edits.changesOf(kept)).toEqual([{ productId: 'p1', overrideMyr: '18' }]);
    expect(edits.standingOf(kept.p1!)).toMatchObject({ price: '18.00', isOvertaken: true });
  });

  it('nothing is, once a save whose answer was lost was read, whatever a colleague sets later', () => {
    const saved = edits.withRead(typed(row(null), '61'), [later('61.00')]);
    const all = edits.withRead(saved, [later('70.00', 3)]);
    expect(edits.pendingOf(all)).toEqual([]);
    expect(edits.changesOf(all)).toEqual([]);
    // The field shows what is there.
    expect(all).toEqual({});
  });

  it('nor is a price that was typed back, as that means no change', () => {
    const back = edits.typeIn(typed(row('18.00'), '20'), row('18.00'), '18');
    // Still as it was typed, for as long as someone may be typing more.
    expect(edits.withRead(back, [later('18.00')]).p1!.next).toBe('18');
    const all = edits.withRead(back, [later('19.00')]);
    expect(all).toEqual({});
    // From here on it is one.
    const again = edits.typeIn(all, later('19.00'), '18');
    expect(edits.changesOf(again)).toEqual([{ productId: 'p1', overrideMyr: '18' }]);
  });

  it('nor is a removal that is done, once someone sets another price', () => {
    const removed = edits.withRead(edits.remove({}, row('18.00')), [later(null)]);
    expect(edits.withRead(removed, [later('19.00', 3)])).toEqual({});
  });

  it('what is not finished stays, whatever was read', () => {
    const all = edits.withRead(typed(row('18.00'), '20'), [later('19.00')]);
    expect(edits.changesOf(edits.withRead(all, [later('70.00', 3)]))).toHaveLength(1);
    expect(edits.pendingOf(edits.withRead(typed(row(null), 'x'), [later('19.00')]))).toHaveLength(1);
  });

  it('nothing is left to remove once someone else has done it', () => {
    const all = edits.withRead(edits.remove({}, row('18.00')), [later(null)]);
    expect(edits.pendingOf(all)).toEqual([]);
    expect(edits.changesOf(all)).toEqual([]);
    expect(edits.standingOf(all.p1!).isOvertaken).toBe(false);
  });

  it('a field that was typed in and emptied again says nothing', () => {
    const all = edits.typeIn(typed(row(null), '18'), row(null), '');
    expect(edits.pendingOf(edits.withRead(all, [later('19.00')]))).toEqual([]);
  });

  it('only what was read later counts, and other products stay as they are', () => {
    const all = edits.withRead(typed(row(null), '19'), [later('19.00', 5)]);
    expect(edits.changesOf(edits.withRead(all, [later(null, 4)]))).toEqual([]);
    expect(edits.changesOf(edits.typeIn(all, later(null, 4), '19'))).toEqual([]);
    expect(edits.rowOf(all, later(null, 4)).overrideMyr).toBe('19.00');
    expect(edits.withRead(all, [row(null, { productId: 'p2', readAt: 9 })])).toEqual(all);
  });

  it('the price without an override is the newest default', () => {
    const all = edits.withRead(edits.remove({}, row('18.00')), [
      row('18.00', { defaultMyr: '17.99', readAt: 2 }),
    ]);
    expect(edits.standingOf(all.p1!).price).toBe('17.99');
  });
});

describe('what someone else did meanwhile', () => {
  const mine = typed(row('18.00'), '20');
  const isOvertaken = (now: string | null) =>
    edits.standingOf(edits.withRead(mine, [later(now)]).p1!).isOvertaken;
  it('is said if the override is another one now', () => {
    expect(isOvertaken('19.00')).toBe(true);
    expect(isOvertaken(null)).toBe(true);
  });
  it('is not if it is as before, or what was sent', () => {
    expect(isOvertaken('18.00')).toBe(false);
    expect(isOvertaken('20.00')).toBe(false);
  });
});

it.each([
  ['a change', null, '18'],
  ['a removal', '18.00', null],
  ['nothing', '18.00', '18'],
  ['what can’t be saved', null, 'x'],
])('the row, the count and what is sent agree: %s', (_, before, next) => {
  const from = row(before);
  const all = next === null ? edits.remove({}, from) : edits.typeIn({}, from, next);
  const { change, problem, isPending } = edits.standingOf(all.p1!);
  expect(edits.pendingOf(all)).toHaveLength(isPending ? 1 : 0);
  expect(isPending).toBe(change !== undefined || problem !== undefined);
  expect(edits.changesOf(all)).toEqual(change ? [change] : []);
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
  expect(edits.standingOf(typed(row(null), '18.5').p1!).price).toBe('18.50');
  expect(edits.standingOf(edits.remove({}, row('18.00')).p1!).price).toBe('17.28');
  expect(edits.standingOf(typed(row(null), 'x').p1!).price).toBeUndefined();
});
