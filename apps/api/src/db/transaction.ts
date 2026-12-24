import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { findDbError } from './db-error.js';

/** A client bound to one open transaction. */
export type Tx = Prisma.TransactionClient;

const MAX_TRIES = 3;
const BACKOFF_MS = 50;

const RETRYABLE = new Set([
  '40P01', // deadlock detected
  '40001', // serialization failure
  '55P03', // lock_timeout reached
]);

const running = new AsyncLocalStorage<{ client: PrismaClient; tx: Tx }>();

/**
 * Runs `work` in one transaction. When PostgreSQL gives up on a lock, the whole of `work` runs
 * again, so it must make no network calls and keep no state between tries. Called inside
 * another `work`, it joins that transaction, and only the outermost call retries.
 */
export async function runInTransaction<T>(
  client: PrismaClient,
  work: (tx: Tx) => Promise<T>,
): Promise<T> {
  const outer = running.getStore();
  return outer?.client === client ? work(outer.tx) : attempt(client, work, 1);
}

async function attempt<T>(
  client: PrismaClient,
  work: (tx: Tx) => Promise<T>,
  tryNo: number,
): Promise<T> {
  try {
    return await client.$transaction((tx) => running.run({ client, tx }, () => work(tx)));
  } catch (error) {
    const code = findDbError(error)?.code;
    if (tryNo === MAX_TRIES || !code || !RETRYABLE.has(code)) throw error;
  }
  // The connection is released by now. A random wait keeps the same two callers from colliding
  // again.
  await sleep(BACKOFF_MS * tryNo * (0.5 + Math.random()));
  return attempt(client, work, tryNo + 1);
}
