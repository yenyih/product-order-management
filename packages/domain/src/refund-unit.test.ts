import { describe, expect, it } from 'vitest';
import { type RefundableUnit, suggestUnits } from './refund-unit.js';

const unit = (id: string, done: Partial<RefundableUnit> = {}): RefundableUnit => ({
  id,
  isBought: false,
  isDelivered: false,
  isInstalled: false,
  isActivated: false,
  ...done,
});
const bought = { isBought: true };
const delivered = { ...bought, isDelivered: true };
const installed = { ...delivered, isInstalled: true };
const activated = { ...installed, isActivated: true };

describe('suggestUnits', () => {
  const all = [
    unit('in use', activated),
    unit('installed', installed),
    unit('delivered', delivered),
    unit('bought', bought),
    unit('not bought'),
  ];

  it('names the least used first', () => {
    expect(suggestUnits(all, 5)).toEqual([
      'not bought',
      'bought',
      'delivered',
      'installed',
      'in use',
    ]);
    expect(suggestUnits(all, 2)).toEqual(['not bought', 'bought']);
  });

  it('keeps the given order among equals, and the list as it is', () => {
    const equals = [unit('b', delivered), unit('a', delivered), unit('c', bought)];
    expect(suggestUnits(equals, 3)).toEqual(['c', 'b', 'a']);
    expect(equals.map(({ id }) => id)).toEqual(['b', 'a', 'c']);
  });

  it('counts an eSIM in use as such, whatever else is known', () => {
    expect(suggestUnits([unit('a', { ...bought, isActivated: true }), unit('b', installed)], 1)).toEqual(['b']);
  });

  it('names no more than there are', () => {
    expect(suggestUnits([unit('a')], 3)).toEqual(['a']);
    expect(suggestUnits([], 1)).toEqual([]);
  });
});
