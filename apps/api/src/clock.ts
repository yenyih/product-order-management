import { Global, Injectable, Module } from '@nestjs/common';
import type { Tx } from './db/transaction.js';

/**
 * For times that come from outside: keeps out typing errors, and years such as 0 that PostgreSQL
 * can't read.
 */
export const isLikelyTime = (date: Date) =>
  date.getUTCFullYear() >= 2000 && date.getUTCFullYear() <= 2100;

/** Where services take the time from, so that tests can move it instead of waiting. */
@Injectable()
export class Clock {
  /**
   * The database's time: workers on different machines share it, so times that one saved can be
   * compared by another. Inside a transaction pass that transaction.
   */
  async now(db: Tx): Promise<Date> {
    const [row] = await db.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    return row!.now;
  }

  /** Milliseconds that only ever grow. For measuring within this process, not for saving. */
  monotonic(): number {
    return performance.now();
  }
}

/** Global, so that a process has one clock. */
@Global()
@Module({ providers: [Clock], exports: [Clock] })
export class ClockModule {}
