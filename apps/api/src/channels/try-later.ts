import { UnrecoverableError } from 'bullmq';
import { findDbError } from '../db/db-error.js';
import { RetryLater } from '../outbox/handlers.js';

const SECOND_MS = 1000;
const MIN_DELAY_MS = 30 * SECOND_MS;
const MAX_DELAY_MS = 60 * 60 * SECOND_MS;
const GIVE_UP_AFTER_MS = 24 * MAX_DELAY_MS;
/** The random part of a delay, as a share of the rest. */
const JITTER = 0.2;

/**
 * What to throw for work that failed `ageMs` after its first try. It goes on for 24 hours, through
 * any outage: each wait is about as long as all before it together, from 30 seconds to an hour. The
 * random part keeps jobs that failed together apart. Then it is an UnrecoverableError: the caller
 * first saves that the work was given up.
 */
export function tryLater(error: unknown, ageMs: number): RetryLater | UnrecoverableError {
  const reason = reasonOf(error);
  if (ageMs >= GIVE_UP_AFTER_MS) {
    return new UnrecoverableError(`given up after 24 hours: ${reason}`);
  }
  const base = Math.min(Math.max(ageMs, MIN_DELAY_MS), MAX_DELAY_MS / (1 + JITTER));
  return new RetryLater(Math.round(base * (1 + JITTER * Math.random())), reason);
}

/** For logs. The database's own messages can quote the buyer's details. */
export function reasonOf(error: unknown): string {
  const dbError = findDbError(error);
  if (dbError) return `database error ${dbError.code ?? dbError.kind}`;
  return error instanceof Error ? error.message : 'unknown error';
}
