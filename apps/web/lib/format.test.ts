import { describe, expect, it } from 'vitest';
import { count, formatMoney, formatTime, startOfDay } from './format.ts';

describe('formatMoney', () => {
  it.each([
    ['0.00', 'MYR 0.00'],
    ['17.28', 'MYR 17.28'],
    ['999.99', 'MYR 999.99'],
    ['1234.50', 'MYR 1,234.50'],
    ['-1234567.05', 'MYR −1,234,567.05'],
    // A JavaScript number would change this one.
    ['9999999999999999.99', 'MYR 9,999,999,999,999,999.99'],
    ['NaN', 'MYR NaN'],
  ])('sets %s as %s', (value, text) => expect(formatMoney(value, 'MYR')).toBe(text));
});

it('formatTime uses Malaysian time, wherever the browser is', () => {
  expect(formatTime('2026-12-24T16:05:00.000Z')).toBe('25 Dec 2026, 00:05');
});

describe('startOfDay', () => {
  it('is midnight in Malaysia', () => {
    expect(startOfDay('2026-12-25')).toBe('2026-12-25T00:00:00+08:00');
    expect(startOfDay('2026-12-31', 1)).toBe('2027-01-01T00:00:00+08:00');
  });

  it('stays within what the API takes on the first day', () => {
    expect(startOfDay('2000-01-01')).toBe('2000-01-01T08:00:00+08:00');
  });

  const notDays = [undefined, '', 'yesterday', '2026-13-01'];
  const unlikelyDays = ['1999-12-31', '0002-12-24', '20260-01-01'];
  it.each([...notDays, ...unlikelyDays])('is nothing for %s', (day) =>
    expect(startOfDay(day)).toBeUndefined(),
  );
});

it('count uses the right word', () => {
  expect([0, 1, 2].map((number) => count(number, 'eSIM'))).toEqual([
    '0 eSIMs',
    '1 eSIM',
    '2 eSIMs',
  ]);
});
