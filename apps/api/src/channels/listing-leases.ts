import { Injectable } from '@nestjs/common';
import { Clock } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';

const MINUTE_MS = 60_000;
/**
 * Renewed before a call to the marketplace once less than half is left. That is much longer than a
 * call can take, so no job can still be sending when the next one takes over.
 */
const LEASE_MS = 5 * MINUTE_MS;
/**
 * How long nothing is sent for a listing after a call without an answer: the marketplace may still
 * be working on it, and what it was sent must not arrive after something newer.
 */
export const NO_ANSWER_HOLD_MS = MINUTE_MS;
/** For a job that finds the listing taken. */
export const WAIT_MS = 15_000;

/** One job at a time tells the marketplace about a listing. */
export interface Lease {
  listingId: string;
  /** Marks the lease as this job's. Changes when it is renewed. */
  until: Date;
  /** The database's time and this process's when the job started, to tell the time without asking. */
  startedAt: Date;
  startedMs: number;
  /** Whether a call was made, so that something may be on its way. */
  hasSent: boolean;
}

/** The lease on a listing (`Listing.pushLeasedUntil`), for every job that sends something about it. */
@Injectable()
export class ListingLeases {
  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
  ) {}

  /** Null if the listing isn't one of `where`, so that there is nothing to do. */
  async claim(where: Prisma.ListingWhereInput & { id: string }): Promise<Lease | 'TAKEN' | null> {
    // Before the other, so that the lease never seems to last longer than it does.
    const startedMs = this.clock.monotonic();
    const now = await this.clock.now(this.db);
    const until = new Date(now.getTime() + LEASE_MS);
    const { count } = await this.db.listing.updateMany({
      where: { ...where, OR: [{ pushLeasedUntil: null }, { pushLeasedUntil: { lte: now } }] },
      data: { pushLeasedUntil: until },
    });
    if (count === 1) {
      return { listingId: where.id, until, startedAt: now, startedMs, hasSent: false };
    }
    return (await this.db.listing.count({ where })) === 1 ? 'TAKEN' : null;
  }

  /** Changes `lease` if less than half of it is left. Throws if another job has taken over. */
  async renew(lease: Lease): Promise<void> {
    if (lease.until > this.fromNow(lease, LEASE_MS / 2)) return;
    const until = this.fromNow(lease, LEASE_MS);
    const { count } = await this.db.listing.updateMany({
      where: { id: lease.listingId, pushLeasedUntil: lease.until },
      data: { pushLeasedUntil: until },
    });
    if (count === 0) throw new LeaseLostError();
    lease.until = until;
  }

  /** After an error it isn't known how the calls ended, so then they count as without an answer. */
  async release(lease: Lease): Promise<void> {
    await this.db.listing.updateMany({
      where: { id: lease.listingId, pushLeasedUntil: lease.until },
      data: { pushLeasedUntil: lease.hasSent ? this.heldUntil(lease) : null },
    });
  }

  /** What to save as the lease after a call without an answer. */
  heldUntil(lease: Lease): Date {
    return this.fromNow(lease, NO_ANSWER_HOLD_MS);
  }

  /** The database's time, without a statement. */
  now(lease: Lease): Date {
    return this.fromNow(lease, 0);
  }

  /** The database's time in `ms` from now, without a statement. */
  private fromNow({ startedAt, startedMs }: Lease, ms: number): Date {
    return new Date(Math.round(startedAt.getTime() + this.clock.monotonic() - startedMs + ms));
  }
}

export class LeaseLostError extends Error {
  constructor() {
    super('it took longer than the lease, and another job has taken over');
  }
}

/** Call it with what is stored, once the listing is locked. */
export function requireLease(lease: Lease, pushLeasedUntil: Date | null): void {
  if (pushLeasedUntil?.getTime() !== lease.until.getTime()) throw new LeaseLostError();
}
