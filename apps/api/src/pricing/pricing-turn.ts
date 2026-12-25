import type { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import { busy } from '../http/api-error.js';
import { atMost } from '../http/at-most.js';
import { lockPricing } from './price-book.js';

/**
 * Changes of prices and listings are made one after the other anyway. Whoever waits for that in the
 * database has a connection, and a dozen of them had all: requests about anything else then failed.
 */
const MAX_RUNNING = 2;
const MAX_WAITING = 20;
const limited = atMost(MAX_RUNNING, MAX_WAITING, () => busy('changes of prices and listings', 5));

/**
 * For changes by staff: `work` in a transaction that has `lockPricing`. 503 if too many wait, and
 * then nothing was done. Never call it inside another `work`, which would wait for its own place.
 */
export const inPricingTurn = <T>(db: PrismaService, work: (tx: Tx) => Promise<T>): Promise<T> =>
  limited(() =>
    db.runInTransaction(async (tx) => {
      await lockPricing(tx);
      return work(tx);
    }),
  );
