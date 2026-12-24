import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { MARKETPLACES, type Marketplace } from './channel-adapter.js';
import { ChannelAdapters } from './channels.module.js';
import { reasonOf } from './try-later.js';

const MINUTE_MS = 60_000;
/** Read again each time, for changes that the marketplace lists late. */
const OVERLAP_MS = 15 * MINUTE_MS;
/**
 * After a long outage each run catches up by this much. The marketplaces allow 15 days, but a run
 * that fails loses all it has read.
 */
const MAX_STEP_MS = 24 * 60 * MINUTE_MS;
/** A run that takes longer has lost its turn, and its result is dropped. */
const LEASE_MS = 10 * MINUTE_MS;

const KINDS = ['ORDER', 'REFUND'] as const;
type Kind = (typeof KINDS)[number];

/** Finds the orders and refunds whose push never came. Any number of workers can run it. */
@Injectable()
export class MarketplacePoller {
  private readonly logger = new Logger(MarketplacePoller.name);

  constructor(
    private readonly db: PrismaService,
    private readonly outbox: OutboxService,
    private readonly clock: Clock,
    private readonly adapters: ChannelAdapters,
  ) {}

  /** True if there is more to catch up on. One source that fails doesn't stop the others. */
  async runOnce(): Promise<boolean> {
    const sources = MARKETPLACES.flatMap((marketplace) =>
      KINDS.map((kind) => ({ marketplace, kind })),
    );
    const results = await Promise.all(
      sources.map(({ marketplace, kind }) =>
        this.poll(marketplace, kind).catch((error: unknown) => {
          this.logger.error(`Polling ${marketplace}:${kind} failed: ${reasonOf(error)}`);
          return false;
        }),
      ),
    );
    return results.includes(true);
  }

  private async poll(marketplace: Marketplace, kind: Kind): Promise<boolean> {
    const source = `${marketplace}:${kind}`;
    const now = await this.clock.now(this.db);
    const lease = await this.lease(source, now);
    if (!lease) return false;
    try {
      const from = new Date(lease.lastPolledAt.getTime() - OVERLAP_MS);
      const to = new Date(Math.min(now.getTime(), lease.lastPolledAt.getTime() + MAX_STEP_MS));
      const adapter = this.adapters.of(marketplace);
      const ids =
        kind === 'ORDER'
          ? await adapter.listOrdersSince(from, to)
          : await adapter.listRefundsSince(from, to);
      const isSaved = await this.save(source, lease.leasedUntil, to, ids);
      return isSaved && to < now;
    } catch (error) {
      // Lets the next run start at once. The lease would also just end.
      await this.db.syncCursor
        .updateMany({ where: { source, leasedUntil: lease.leasedUntil }, data: { leasedUntil: null } })
        .catch(() => {});
      throw error;
    }
  }

  /** Null while another worker polls this source. */
  private async lease(source: string, now: Date) {
    // The first time ever it starts here. Reaching back would buy eSIMs for orders that were
    // served before this system existed.
    await this.db.syncCursor.createMany({
      data: [{ source, lastPolledAt: now }],
      skipDuplicates: true,
    });
    const leasedUntil = new Date(now.getTime() + LEASE_MS);
    const [cursor] = await this.db.syncCursor.updateManyAndReturn({
      where: { source, OR: [{ leasedUntil: null }, { leasedUntil: { lte: now } }] },
      data: { leasedUntil },
      select: { lastPolledAt: true },
    });
    return cursor ? { leasedUntil, lastPolledAt: cursor.lastPolledAt } : null;
  }

  /** The cursor moves together with what was found, or not at all. False if the lease is lost. */
  private save(source: string, leasedUntil: Date, to: Date, ids: string[]): Promise<boolean> {
    return this.db.runInTransaction(async (tx) => {
      const { count } = await tx.syncCursor.updateMany({
        where: { source, leasedUntil },
        data: { lastPolledAt: to, leasedUntil: null },
      });
      if (count === 0) return false;
      const events = ids.map((id) => ({ type: 'order.fetch' as const, entityId: `${source}:${id}` }));
      if (events.length > 0) await this.outbox.add(tx, events);
      return true;
    });
  }
}
