import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { money, toText } from './money.js';
import { defaultPrice, effectivePrice } from './pricing.js';

describe('defaultPrice', () => {
  it('is net price x markup x rate', () => {
    const rule = { markup: money('1.5'), usdMyrRate: money('4.00') };
    expect(toText(defaultPrice(money('2.88'), rule))).toBe('17.28');
  });

  it('rounds once, at the end, half-up', () => {
    const rule = { markup: money('1.25'), usdMyrRate: money('4.2') };
    expect(defaultPrice(money('0.86'), rule).toString()).toBe('4.52'); // 4.515
  });

  it('accepts another copy of Decimal', () => {
    const Foreign = Decimal.clone({ precision: 2 });
    const rule = { markup: new Foreign('1.5'), usdMyrRate: new Foreign('4.00') };
    expect(toText(defaultPrice(new Foreign('2.88'), rule))).toBe('17.28');
  });
});

describe('effectivePrice', () => {
  it('uses the override when there is one, even zero', () => {
    expect(toText(effectivePrice(money('17.28'), money('20')))).toBe('20.00');
    expect(toText(effectivePrice(money('17.28'), money('0')))).toBe('0.00');
  });

  it('otherwise uses the default', () => {
    expect(toText(effectivePrice(money('17.28'), null))).toBe('17.28');
  });
});
