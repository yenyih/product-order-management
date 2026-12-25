import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { untilRead } from './use-api.ts';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('waits for a reading that is under way', async () => {
  let isReading = true;
  const done = vi.fn();
  void untilRead(() => isReading).then(done);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(done).not.toHaveBeenCalled();
  isReading = false;
  await vi.advanceTimersByTimeAsync(100);
  expect(done).toHaveBeenCalledWith(true);
});

it('gives up on one that never ends, after the longest that a request takes', async () => {
  const done = vi.fn();
  void untilRead(() => true).then(done);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(done).toHaveBeenCalledWith(false);
});
