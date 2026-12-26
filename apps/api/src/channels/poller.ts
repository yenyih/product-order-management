import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import { MARKETPLACES } from './channel-adapter.js';
import { ChannelAdapters } from './channels.module.js';
import { MarketplaceFetches } from './marketplace-fetches.js';
import { reasonOf } from './try-later.js';

const MINUTE_MS = 60_000;
/** Read again each time, for changes that the marketplace lists late. */
const OVERLAP_MS = 15 * MINUTE_MS;
/**
 * After a long outage each run catches up by this much. The marketplaces allow 15 days, but a run
 * that fails loses all it has read.
 */
const MAX_STEP_MS = 24 * 60 * MINUTE_MS;
/**
 * Renewed between pages once less than half is left. That is much longer than a page can take. A run
 * that lets it end can lose its turn, and its result is dropped.
 */
const LEASE_MS = 10 * MINUTE_MS;

const KINDS = ['ORDER', 'REFUND'] as const;

/** Each has its own cursor, lease and timer. */
export const POLL_SOURCES = MARKETPLACES.flatMap((marketplace) =>
  KINDS.map((kind) => ({ marketplace, kind })),
);
export type PollSource = (typeof POLL_SOURCES)[number];

interface Lease {
  /** Marks the lease as this run's. Changes when it is renewed. */
  until: Date;
  lastPolledAt: Date;
  /** The database's time and this process's when the run started, to tell the time without asking. */
  startedAt: Date;
  startedMs: number;
}

/** Finds the orders and refunds whose push never came. Any number of workers can run it. */
@Injectable()
export class MarketplacePoller {
  private readonly logger = new Logger(MarketplacePoller.name);

  constructor(
    private readonly db: PrismaService,
    private readonly fetches: MarketplaceFetches,
    private readonly clock: Clock,
    private readonly adapters: ChannelAdapters,
  ) {}

  /** True if there is more to catch up on. Logs what goes wrong instead of throwing it. */
  async poll(source: PollSource): Promise<boolean> {
    const name = `${source.marketplace}:${source.kind}`;
    try {
      // Before the other, so that the lease never seems to last longer than it does.
      const startedMs = this.clock.monotonic();
      const now = await this.clock.now(this.db);
      const lease = await this.lease(name, now, startedMs);
      return lease ? await this.run(source, name, lease, now) : false;
    } catch (error) {
      this.logger.error(`Polling ${name} failed: ${reasonOf(error)}`);
      return false;
    }
  }

  private async run(
    { marketplace, kind }: PollSource,
    name: string,
    lease: Lease,
    now: Date,
  ): Promise<boolean> {
    try {
      const from = new Date(lease.lastPolledAt.getTime() - OVERLAP_MS);
      const to = new Date(Math.min(now.getTime(), lease.lastPolledAt.getTime() + MAX_STEP_MS));
      const adapter = this.adapters.of(marketplace);
      const renew = () => this.renew(name, lease);
      const ids =
        kind === 'ORDER'
          ? await adapter.listOrdersSince(from, to, renew)
          : await adapter.listRefundsSince(from, to, renew);
      // The cursor moves together with what was found, or not at all.
      await this.db.runInTransaction(async (tx) => {
        const { count } = await tx.syncCursor.updateMany({
          where: { source: name, leasedUntil: lease.until },
          data: { lastPolledAt: to, leasedUntil: null },
        });
        if (count === 0) throw new LeaseLostError();
        await this.fetches.request(tx, marketplace, kind, ids);
      });
      return to < now;
    } catch (error) {
      // Lets the next run start at once. The lease would also just end.
      await this.db.syncCursor
        .updateMany({
          where: { source: name, leasedUntil: lease.until },
          data: { leasedUntil: null },
        })
        .catch(() => {});
      throw error;
    }
  }

  /** Null while another worker polls this source. */
  private async lease(source: string, now: Date, startedMs: number): Promise<Lease | null> {
    // The first time ever it starts here, as there is nothing to catch up on. That doesn't keep out
    // orders from before: they are listed too once they change. FetchHandler leaves them out.
    await this.db.syncCursor.createMany({
      data: [{ source, lastPolledAt: now }],
      skipDuplicates: true,
    });
    const until = new Date(now.getTime() + LEASE_MS);
    const [cursor] = await this.db.syncCursor.updateManyAndReturn({
      where: { source, OR: [{ leasedUntil: null }, { leasedUntil: { lte: now } }] },
      data: { leasedUntil: until },
      select: { lastPolledAt: true },
    });
    if (!cursor) return null;
    return { until, lastPolledAt: cursor.lastPolledAt, startedAt: now, startedMs };
  }

  /** Changes `lease` if less than half of it is left. Throws if another worker has taken over. */
  private async renew(source: string, lease: Lease): Promise<void> {
    const elapsedMs = this.clock.monotonic() - lease.startedMs;
    const now = Math.round(lease.startedAt.getTime() + elapsedMs);
    if (lease.until.getTime() > now + LEASE_MS / 2) return;
    const until = new Date(now + LEASE_MS);
    const { count } = await this.db.syncCursor.updateMany({
      where: { source, leasedUntil: lease.until },
      data: { leasedUntil: until },
    });
    if (count === 0) throw new LeaseLostError();
    lease.until = until;
  }
}

class LeaseLostError extends Error {
  constructor() {
    super('it took longer than its lease, and another worker has taken over. Nothing was saved');
  }
}
