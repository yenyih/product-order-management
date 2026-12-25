import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as texts from './audit-texts.ts';

const API = new URL('../../api/src/', import.meta.url);
const sources = readdirSync(API, { recursive: true, encoding: 'utf8' })
  .filter((path) => path.endsWith('.ts') && !/generated|\.test\.ts$/.test(path))
  .map((path) => readFileSync(new URL(path, API), 'utf8'));
const all = (pattern: RegExp) =>
  sources.flatMap((source) => [...source.matchAll(pattern)].map(([, found]) => found!));

/** As the API writes them. Those of refunds go through `record`, without their first part. */
const ACTIONS = new Set([
  ...all(/'((?:user|listing|price|settings|catalogue|order|marketplace_fetch)\.[a-z_]+)'/g),
  ...all(/\brecord\(\s*(?:refund\.id|null|lines\[0\]!\.refundId|line\.refundId|tx, orderId),\s*'([a-z_]+)'/g).map(
    (action) => `refund.${action}`,
  ),
  'refund.rejected',
  'refund.withdrawn',
]);
/** Events for the queue and permissions look alike. */
const OTHERS = ['outbox/events.ts', 'auth/permissions.ts']
  .map((path) => readFileSync(new URL(path, API), 'utf8'))
  .join('\n');

it('has words for every action and entity of the API', () => {
  const actions = [...ACTIONS].filter((action) => !OTHERS.includes(`'${action}'`));
  expect(actions.length).toBeGreaterThan(40);
  expect(actions.filter((action) => texts.actionText(action).startsWith('Unknown'))).toEqual([]);
  const entities = new Set(all(/\bentity: '(\w+)'/g));
  expect(entities.size).toBeGreaterThan(6);
  expect([...entities].filter((entity) => !Object.hasOwn(texts.ENTITIES, entity))).toEqual([]);
  expect(texts.actionText('new.thing')).toBe('Unknown (new.thing)');
});

describe('what has changed', () => {
  const ID = '0199a2aa-1e2d-776c-84aa-18cae4812c25';
  const of = (before: unknown, after: unknown, names = new Map<string, string>()) =>
    texts.changesOf(before, after, names).map(({ label, before, after }) => [label, before, after]);

  it('is each value of before and after, in words', () => {
    expect(of({ role: 'FINANCE' }, { role: 'ADMIN' })).toEqual([['Role', 'Finance', 'Admin']]);
    expect(of({ active: true }, { active: false })).toEqual([['Can log in', 'Yes', 'No']]);
    expect(
      of({ channel: 'SHOPEE', overrideMyr: null }, { channel: 'SHOPEE', overrideMyr: '1217.50' }),
    ).toEqual([
      ['Channel', undefined, 'Shopee'],
      ['Override', 'none', 'MYR 1,217.50'],
    ]);
  });

  it('leaves out what is the same, where something else is not', () => {
    const before = { title: 'Old', tier1Name: 'Data', variationCount: 5 };
    expect(of(before, { ...before, title: 'New' })).toEqual([['Title', 'Old', 'New']]);
  });

  it('has only one side for what was made or found', () => {
    expect(of(null, { name: 'Aisyah', role: 'OPERATIONS' })).toEqual([
      ['Name', undefined, 'Aisyah'],
      ['Role', undefined, 'Operations'],
    ]);
    expect(of({ failed: 3 }, null)).toEqual([['Prices not taken', '3', undefined]]);
  });

  it('counts ids, and names those that it knows', () => {
    expect(of(null, { unitIds: [ID, ID] })).toEqual([['eSIMs', undefined, '2']]);
    expect(of(null, { unitId: ID })).toEqual([]);
    expect(of(null, { destination: ID }, new Map([[ID, 'China']]))).toEqual([
      ['Destination', undefined, 'China'],
    ]);
  });

  it('goes into lists and what is inside others', () => {
    expect(of(null, { belowCost: { WEBSITE: 0, SHOPEE: 2 } })).toEqual([
      ['Below cost now', undefined, 'Website: 0, Shopee: 2'],
    ]);
    expect(
      of(null, { lines: [{ lineId: ID, buyerRefundMyr: '5.00' }, { lineId: ID, buyerRefundMyr: '6.00' }] }),
    ).toEqual([['eSIMs of the refund', undefined, 'Buyer gets: MYR 5.00; Buyer gets: MYR 6.00']]);
    // Nothing is left of these without their ids.
    expect(of(null, { lines: [{ lineId: ID }, { lineId: ID }] })).toEqual([
      ['eSIMs of the refund', undefined, '2'],
    ]);
    expect(of(null, { codes: ['PURCHASE_FAILED'] })).toEqual([
      ['What it was about', undefined, 'Buy again: a purchase failed'],
    ]);
  });

  it('says what a listing is for, and what a check has found', () => {
    const names = new Map([[ID, 'Vietnam']]);
    expect(of(null, { destinationId: ID }, names)).toEqual([['Destination', undefined, 'Vietnam']]);
    const lines = [{ lineId: ID, usage: 'NOT_ACTIVATED' }, { lineId: ID, usage: 'USED' }];
    expect(of(null, { refundId: ID, lines })).toEqual([
      ['eSIMs of the refund', undefined, 'Use: Not activated; Use: Used'],
    ]);
    expect(of(null, { usage: [{ unitId: ID, usageAtRequest: 'UNKNOWN' }] })).toEqual([
      ['Use', undefined, 'Use not known'],
    ]);
    expect(of(null, { lines: [{ lineId: ID, result: 'NOT_SUPPORTED' }] })).toEqual([
      ['eSIMs of the refund', undefined, 'Ending it: Not possible for this kind'],
    ]);
  });

  it('shows none of the words that only the code knows', () => {
    const codes = ['NOT_ACTIVATED', 'USED', 'UNKNOWN', 'DONE', 'NOT_SUPPORTED', 'NOT_ALLOWED', 'NOT_USED', 'MISMATCH'];
    for (const code of codes) {
      expect(of(null, { lines: [{ usage: code, result: code }] })[0]![2]).not.toMatch(/[A-Z]{3}/);
    }
    expect(of(null, { changed: ['buyerEmail'] })).toEqual([
      ['Changed', undefined, 'The buyer’s email'],
    ]);
    expect(of(null, { question: 'termination' })).toEqual([['Asked about', undefined, 'Ending it']]);
    expect(of(null, { question: 'usage' })).toEqual([['Asked about', undefined, 'Use']]);
    expect(of(null, { channel: 'SHOPEE', kind: 'REFUND', externalId: 'R1' })).toEqual([
      ['Channel', undefined, 'Shopee'],
      ['Kind', undefined, 'Refund'],
      ['Number', undefined, 'R1'],
    ]);
    // An item that had no product yet: its code says which it has now.
    expect(of({ productId: null }, { productId: ID, productCode: 'A-1' })).toEqual([
      ['Product code', undefined, 'A-1'],
    ]);
    expect(of(null, { from: [ID], unnamed: [{ lineId: ID }] })).toEqual([
      ['Refunds put into this one', undefined, '1'],
      ['eSIMs to confirm again', undefined, '1'],
    ]);
  });

  it('keeps a name that is new readable', () => {
    expect(of(null, { someNewField: 'x' })).toEqual([['Some new field', undefined, 'x']]);
  });
});
