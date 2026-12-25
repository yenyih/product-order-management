import { describe, expect, it } from 'vitest';
import { scaleOf, sizeOf } from './chart.ts';

describe('sizeOf', () => {
  it('reads what the API sends, and nothing for no value', () => {
    expect(sizeOf('12.50')).toBe(12.5);
    expect(sizeOf('-3.10')).toBe(-3.1);
    expect(sizeOf(4)).toBe(4);
    expect(sizeOf(null)).toBe(0);
  });
});

describe('scaleOf', () => {
  it.each([
    [[0], [0, 1]],
    [[3], [0, 1, 2, 3]],
    [[95], [0, 20, 40, 60, 80, 100]],
    [[1234], [0, 500, 1000, 1500]],
    [[0.4], [0, 0.1, 0.2, 0.3, 0.4]],
    [[-7.5, 20], [-10, 0, 10, 20]],
    [[-3], [-3, -2, -1, 0]],
  ])('%j has the ticks %j', (values, ticks) => {
    expect(scaleOf(values)).toEqual(ticks);
  });
});
