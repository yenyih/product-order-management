import { UnrecoverableError } from 'bullmq';
import type { Clock } from '../clock.js';
import { findDbError } from '../db/db-error.js';
import type { PrismaService } from '../db/prisma.service.js';
import { RetryLater } from '../outbox/handlers.js';

const SECOND_MS = 1000;
const MIN_DELAY_MS = 30 * SECOND_MS;
const MAX_DELAY_MS = 60 * 60 * SECOND_MS;
const GIVE_UP_AFTER_MS = 24 * MAX_DELAY_MS;

/**
 * What to throw for a job that failed `ageMs` after its event was added. No sweep would bring such
 * a job back, so it goes on for 24 hours, through any outage: each wait is as long as all before it
 * together, from 30 seconds to an hour. Then it fails for good, which is logged as an error.
 */
export function tryLater(error: unknown, ageMs: number): Error {
  const reason = reasonOf(error);
  if (ageMs >= GIVE_UP_AFTER_MS) {
    return new UnrecoverableError(`given up after 24 hours: ${reason}`);
  }
  return new RetryLater(Math.min(Math.max(ageMs, MIN_DELAY_MS), MAX_DELAY_MS), reason);
}

/** For logs. The database's own messages can quote the buyer's details. */
export function reasonOf(error: unknown): string {
  const dbError = findDbError(error);
  if (dbError) return `database error ${dbError.code ?? dbError.kind}`;
  return error instanceof Error ? error.message : 'unknown error';
}

/** How long ago the job's event was added. */
export async function ageOfEvent(db: PrismaService, clock: Clock, eventId: string): Promise<number> {
  const event = await db.outboxEvent.findUnique({
    where: { id: eventId },
    select: { createdAt: true },
  });
  return event ? (await clock.now(db)).getTime() - event.createdAt.getTime() : Infinity;
}
