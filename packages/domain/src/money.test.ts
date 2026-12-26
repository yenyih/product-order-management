import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { allocate, fromWireNumber, money, roundMyr, toText } from './money.js';

// Stands in for Prisma's Decimal: same library, different class.
const Foreign = Decimal.clone({ precision: 5 });

describe('money', () => {
  it('reads decimal text exactly', () => {
    expect(money('0.1').plus(money('0.2')).toString()).toBe('0.3');
    expect(money('-12.50').toString()).toBe('-12.5');
    expect(money('12345678901234567890.123456789').toFixed()).toBe('12345678901234567890.123456789');
  });

  it.each([1.1, 0, NaN, Infinity, null, undefined, {}])('refuses the non-text value %s', (value) => {
    expect(() => money(value as never)).toThrow();
  });

  it.each(['', ' ', ' 1', '1 ', 'abc', '1,000', '1.', '.5', '+1', '1e3', '0x1A', 'NaN', 'Infinity'])(
    'refuses the text "%s"',
    (value) => {
      expect(() => money(value)).toThrow();
    },
  );

  it('accepts another copy of Decimal and keeps its own precision', () => {
    const value = money(new Foreign('1234567.89'));
    expect(value.toString()).toBe('1234567.89');
    expect(value.times(money('3')).toString()).toBe('3703703.67');
  });

  it('refuses a non-finite Decimal', () => {
    expect(() => money(new Decimal(NaN))).toThrow();
    expect(() => money(new Decimal(Infinity))).toThrow();
  });

  it('leaves the global decimal.js settings alone', () => {
    expect(Decimal.precision).toBe(20);
    expect(Decimal.rounding).toBe(Decimal.ROUND_HALF_UP);
  });
});

describe('fromWireNumber', () => {
  it('reads the number as printed', () => {
    expect(fromWireNumber(2.88).toString()).toBe('2.88');
    expect(fromWireNumber(1e-7).toFixed()).toBe('0.0000001');
  });

  it.each([NaN, Infinity, -Infinity, '1.5', null])('refuses %s', (value) => {
    expect(() => fromWireNumber(value as never)).toThrow();
  });
});

describe('rounding and text', () => {
  it('rounds half-up to 2 decimals', () => {
    expect(roundMyr(money('4.515')).toString()).toBe('4.52');
    expect(roundMyr(money('4.5149')).toString()).toBe('4.51');
    expect(roundMyr(money('-4.515')).toString()).toBe('-4.52');
  });

  it('writes 2 decimals and never a negative zero', () => {
    expect(toText(money('17.28'))).toBe('17.28');
    expect(toText(money('5'))).toBe('5.00');
    expect(toText(money('-0.001'))).toBe('0.00');
    expect(toText(new Foreign('4.515'))).toBe('4.52');
  });
});

describe('allocate', () => {
  const split = (total: string, weights: string[]) =>
    allocate(money(total), weights.map((weight) => money(weight))).map(toText);

  it('puts the remainder on the last item', () => {
    expect(split('10.00', ['1', '1', '1'])).toEqual(['3.33', '3.33', '3.34']);
    expect(split('-10.00', ['1', '1', '1'])).toEqual(['-3.33', '-3.33', '-3.34']);
    expect(split('0.01', ['1', '1'])).toEqual(['0.00', '0.01']);
  });

  it('keeps the remainder off zero-weight items', () => {
    expect(split('10.00', ['1', '1', '1', '0'])).toEqual(['3.33', '3.33', '3.34', '0.00']);
    expect(split('-10.00', ['1', '1', '1', '0'])).toEqual(['-3.33', '-3.33', '-3.34', '0.00']);
    expect(split('10.00', ['1', '0', '1', '1', '0'])).toEqual(['3.33', '0.00', '3.33', '3.34', '0.00']);
  });

  it('follows the weights', () => {
    expect(split('100.00', ['17.28', '4.52'])).toEqual(['79.26', '20.74']);
    expect(split('10.00', ['1', '0'])).toEqual(['10.00', '0.00']);
  });

  it('splits equally when every weight is zero', () => {
    expect(split('1.00', ['0', '0'])).toEqual(['0.50', '0.50']);
    expect(split('-1.00', ['0', '0', '0'])).toEqual(['-0.33', '-0.33', '-0.34']);
  });

  it('always adds up to the total', () => {
    for (const total of ['0.00', '0.02', '-0.02', '999999.99', '-7.77']) {
      const parts = allocate(money(total), [money('3'), money('0.7'), money('11'), money('0')]);
      expect(toText(parts.reduce((sum, part) => sum.plus(part), money('0')))).toBe(total);
    }
  });

  it('returns nothing for a zero total with no weights', () => {
    expect(split('0', [])).toEqual([]);
  });

  it('refuses what it cannot split', () => {
    expect(() => split('1.00', [])).toThrow();
    expect(() => split('1.00', ['2', '-1'])).toThrow();
    expect(() => split('1.005', ['1'])).toThrow();
  });
});
