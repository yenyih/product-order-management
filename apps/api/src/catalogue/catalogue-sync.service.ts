import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { reasonOf } from '../channels/try-later.js';
import { Clock } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { check } from '../http/refusal.js';
import { type CostEffects, PricingService } from '../pricing/pricing.service.js';
import { ProviderClient } from '../provider/provider.client.js';
import { ProviderError } from '../provider/provider.types.js';
import { CatalogueService, type SyncResult } from './catalogue.service.js';

const HOUR_MS = 60 * 60_000;
const EVERY_MS = 24 * HOUR_MS;
const RETRY_AFTER_MS = HOUR_MS;
/** Far longer than reading the catalogue takes. A run that lets it end saves nothing. */
const LEASE_MS = 10 * 60_000;
/** A product goes off sale when a run misses it this long after the first that did. */
const DELIST_AFTER_MS = 20 * HOUR_MS;
/** The row of SyncCursor. Its `lastPolledAt` is when the last run that succeeded was started. */
const SOURCE = 'PROVIDER:PRODUCTS';

export interface SyncReport extends SyncResult, CostEffects {
  /** Rows that could be read, and those that could not. */
  products: number;
  rejected: number;
}

/** Takes over what the provider lists, with what that means for our prices. One run at a time. */
@Injectable()
export class CatalogueSync {
  private readonly logger = new Logger(CatalogueSync.name);

  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly provider: ProviderClient,
    private readonly catalogue: CatalogueService,
    private readonly pricing: PricingService,
    private readonly audit: AuditService,
  ) {}

  /** Once a day, and an hour after a run that failed. Logs what goes wrong instead of throwing it. */
  async runIfDue(): Promise<void> {
    // Without a lease, it is due again as soon as someone looks.
    let outlook = 'next try in 5 minutes';
    try {
      const now = await this.clock.now(this.db);
      const until = await this.lease(now, {
        lastPolledAt: { lte: new Date(now.getTime() - EVERY_MS) },
        AND: [
          { OR: [{ failedAt: null }, { failedAt: { lte: new Date(now.getTime() - RETRY_AFTER_MS) } }] },
        ],
      });
      if (until) await this.run(now, until, null, (text) => (outlook = text));
    } catch (error) {
      this.logger.error(`The catalogue sync failed, ${outlook}: ${reasonOf(error)}`);
    }
  }

  /** For staff who don't want to wait. Throws ProviderError if the catalogue can't be read. */
  async runNow(actorId: string): Promise<SyncReport> {
    const now = await this.clock.now(this.db);
    const until = await this.lease(now, {});
    if (!until) check({ code: 'SYNC_RUNNING', message: 'The catalogue is being read already' });
    return this.run(now, until!, actorId);
  }

  /** `checkedAt` is about the last run that worked, and `failedAt` about a later one that didn't. */
  async state(): Promise<{ checkedAt: Date | null; failedAt: Date | null; isChecking: boolean }> {
    const now = await this.clock.now(this.db);
    const row = await this.db.syncCursor.findUnique({ where: { source: SOURCE } });
    return {
      // Before the first one it is the beginning of time.
      checkedAt: row && row.lastPolledAt.getTime() > 0 ? row.lastPolledAt : null,
      failedAt: row?.failedAt ?? null,
      isChecking: row?.leasedUntil ? row.leasedUntil > now : false,
    };
  }

  /** Null if another run is going on, or `due` doesn't match. */
  private async lease(now: Date, due: Prisma.SyncCursorWhereInput): Promise<Date | null> {
    await this.db.syncCursor.createMany({
      data: [{ source: SOURCE, lastPolledAt: new Date(0) }],
      skipDuplicates: true,
    });
    const until = new Date(now.getTime() + LEASE_MS);
    const { count } = await this.db.syncCursor.updateMany({
      where: {
        ...due,
        source: SOURCE,
        OR: [{ leasedUntil: null }, { leasedUntil: { lte: now } }],
      },
      data: { leasedUntil: until },
    });
    return count === 1 ? until : null;
  }

  /** Tells `onFailure` what comes next, in words for the log. */
  private async run(
    now: Date,
    until: Date,
    actorId: string | null,
    onFailure: (outlook: string) => void = () => {},
  ): Promise<SyncReport> {
    const lease = { source: SOURCE, leasedUntil: until };
    try {
      const { products, rejected } = await this.provider.listProducts();
      if (products.length === 0) throw new ProviderError('products/list', 'no usable product');
      const codes = [...products, ...rejected].map(({ productCode }) => productCode);
      const present = codes.filter((code) => code !== null);
      const report = await this.db.runInTransaction(async (tx) => {
        // The listings come before the products, as everywhere. They stay locked until the new costs
        // and what these do to the listings are saved, so neither is seen without the other.
        await this.pricing.lockAll(tx);
        const { count } = await tx.syncCursor.updateMany({
          where: lease,
          data: { lastPolledAt: now, leasedUntil: null, failedAt: null },
        });
        if (count === 0) throw new LeaseLostError();
        const { repriced, ...result } = await this.catalogue.write(tx, products, {
          now,
          present,
          // A row that doesn't say which product it is could be any of them.
          isComplete: present.length === codes.length,
          delistAfterMs: DELIST_AFTER_MS,
        });
        const effects = await this.pricing.onCostChange(tx, repriced);
        const read = { products: products.length, rejected: rejected.length };
        const found = { ...read, ...result, ...effects };
        // The daily run is recorded only if staff have to know what it did: to costs and prices, or
        // that marketplaces may go on selling what we can't buy any more.
        const hasEffect =
          repriced.length > 0 ||
          result.delisted > 0 ||
          effects.breached > 0 ||
          Object.values(effects.belowCost).some((count) => count > 0);
        if (actorId || hasEffect) {
          await this.audit.record(tx, [
            {
              actorId,
              action: 'catalogue.sync',
              entity: 'SyncCursor',
              entityId: SOURCE,
              before: null,
              after: found,
            },
          ]);
        }
        return found;
      });
      this.log(report, rejected);
      return report;
    } catch (error) {
      const nextTry = new Date(now.getTime() + RETRY_AFTER_MS).toISOString();
      const outlook = await this.db.syncCursor
        .updateMany({ where: lease, data: { leasedUntil: null, failedAt: now } })
        .then(
          ({ count }) => (count === 1 ? `next try from ${nextTry}` : 'another run has taken over'),
          // The lease is still there: its 10 minutes, and the 5 until someone looks.
          () => 'next try once its lease has ended, within about 15 minutes',
        );
      onFailure(outlook);
      throw error;
    }
  }

  private log(report: SyncReport, rejected: { reason: string }[]): void {
    const { products, inserted, costChanged, delisted, belowCost, breached } = report;
    const losses = Object.entries(belowCost).map(([channel, count]) => `${channel} ${count}`);
    this.logger.log(
      `Read ${products} products: ${inserted} new, ${costChanged} with a new cost, ${delisted} off ` +
        `sale. Prices newly below cost: ${losses.join(', ')}. Listings newly in breach: ${breached}`,
    );
    if (rejected.length === 0) return;
    const reasons = rejected.slice(0, 5).map(({ reason }) => reason);
    this.logger.warn(`${rejected.length} products could not be read, such as: ${reasons.join('; ')}`);
  }
}

class LeaseLostError extends Error {
  constructor() {
    super('it took longer than its lease, so nothing was saved');
  }
}
