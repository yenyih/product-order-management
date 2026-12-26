import { describe, expect, it } from 'vitest';
import * as periods from './periods.ts';

describe('today', () => {
  it.each([
    // Malaysia is 8 hours ahead.
    ['2026-12-25T15:59:59Z', '2026-12-25'],
    ['2026-12-25T16:00:00Z', '2026-12-26'],
    ['2026-12-31T16:00:00Z', '2027-01-01'],
  ])('%s is %s in Malaysia', (now, day) => {
    expect(periods.today(new Date(now))).toBe(day);
  });
});

describe('the shortcuts', () => {
  const of = (day: string) =>
    Object.fromEntries(
      Object.entries(periods.shortcuts(day)).map(([name, { from, to }]) => [name, `${from} ${to}`]),
    );

  it('have both ends included', () => {
    expect(of('2026-12-25')).toEqual({
      LAST_30_DAYS: '2026-11-26 2026-12-25',
      THIS_MONTH: '2026-12-01 2026-12-25',
      LAST_MONTH: '2026-11-01 2026-11-30',
      THIS_YEAR: '2026-01-01 2026-12-25',
    });
  });

  it('go over the start of a year, and know leap years', () => {
    expect(of('2027-01-01')).toEqual({
      LAST_30_DAYS: '2026-12-03 2027-01-01',
      THIS_MONTH: '2027-01-01 2027-01-01',
      LAST_MONTH: '2026-12-01 2026-12-31',
      THIS_YEAR: '2027-01-01 2027-01-01',
    });
    expect(of('2028-03-31').LAST_MONTH).toBe('2028-02-01 2028-02-29');
  });

  it('are recognised by their days', () => {
    expect(periods.shortcutOf({ from: '2026-11-01', to: '2026-11-30' }, '2026-12-25')).toBe('LAST_MONTH');
    expect(periods.shortcutOf({ from: '2026-11-02', to: '2026-11-30' }, '2026-12-25')).toBe('');
  });
});

it('a day in words', () => {
  expect(periods.dayText('2026-12-05')).toBe('5 Dec 2026');
  expect(periods.dayText('no day')).toBe('no day');
});
