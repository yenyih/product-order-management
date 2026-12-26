import { UnrecoverableError } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RetryLater } from '../outbox/handlers.js';
import { tryLater } from './try-later.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const delayOf = (ageMs: number, random: number) => {
  vi.spyOn(Math, 'random').mockReturnValue(random);
  const error = tryLater(new Error('HTTP 500'), ageMs);
  expect(error).toBeInstanceOf(RetryLater);
  return (error as RetryLater).delayMs;
};

afterEach(() => vi.restoreAllMocks());

describe('tryLater', () => {
  it.each([
    [0, 30_000, 36_000],
    [10 * MINUTE, 10 * MINUTE, 12 * MINUTE],
    // An hour is the most, the random part included.
    [5 * HOUR, 50 * MINUTE, HOUR],
  ])('after %d ms waits from %d to %d ms, at random', (ageMs, least, most) => {
    expect(delayOf(ageMs, 0)).toBe(least);
    expect(delayOf(ageMs, 1)).toBe(most);
  });

  it('gives up after 24 hours', () => {
    expect(tryLater(new Error('HTTP 500'), 24 * HOUR)).toBeInstanceOf(UnrecoverableError);
  });
});
