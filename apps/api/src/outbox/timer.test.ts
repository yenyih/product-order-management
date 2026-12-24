import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTimer } from './timer.js';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('startTimer', () => {
  it('runs at once, then again each interval after the last run ended', async () => {
    const ends: (() => void)[] = [];
    const run = vi.fn(() => new Promise<void>((resolve) => ends.push(resolve)));
    const stop = startTimer('test', 1000, run);
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(1);

    ends[0]!();
    await vi.advanceTimersByTimeAsync(999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);

    ends[1]!();
    await stop();
  });

  it('runs again at once while the run returns true', async () => {
    const run = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(1);
    const stop = startTimer('test', 1000, run);

    await vi.advanceTimersByTimeAsync(10);
    expect(run).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(900);
    expect(run).toHaveBeenCalledTimes(3);
    await stop();
  });

  it('logs an error and goes on', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const run = vi.fn().mockRejectedValueOnce(new Error('no luck')).mockResolvedValue(undefined);
    const stop = startTimer('test', 1000, run);

    await vi.advanceTimersByTimeAsync(1000);
    expect(error).toHaveBeenCalledExactlyOnceWith('test failed: no luck');
    expect(run).toHaveBeenCalledTimes(2);
    await stop();
  });

  it('waits for the current run when stopped, and never runs again', async () => {
    let end = () => {};
    const run = vi.fn(() => new Promise<void>((resolve) => (end = resolve)));
    const stop = startTimer('test', 1000, run);

    let stopped = false;
    const stopping = stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(5000);
    expect(stopped).toBe(false);

    end();
    await stopping;
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
