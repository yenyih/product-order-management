import { toText } from '@esim/domain';
import { Injectable, Logger, Module, type OnModuleInit } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { type Marketplace, MarketplaceError, type PriceResult } from '../channels/channel-adapter.js';
import { ChannelAdapters, ChannelsModule } from '../channels/channels.module.js';
import { tryLater } from '../channels/try-later.js';
import { Clock, ClockModule } from '../clock.js';
import { lockListings } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import { Prisma } from '../generated/prisma/client.js';
import { OutboxHandlers, RetryLater } from '../outbox/handlers.js';
import { hasNewerEvent } from '../outbox/newer-event.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { Sweeper } from '../outbox/sweeper.js';
import { type PricedListing, type PricedVariation, priceOf, readPriceBook } from './price-book.js';

const MINUTE_MS = 60_000;
/**
 * Renewed before a call to the marketplace once less than half is left. That is much longer than a
 * call can take, so no job can still be sending when the next one takes over.
 */
const LEASE_MS = 5 * MINUTE_MS;
/**
 * How long nothing is sent for a listing after a call without an answer: the marketplace may still
 * be working on it, and its old price must not arrive after a newer one.
 */
const NO_ANSWER_HOLD_MS = MINUTE_MS;
/** For a job that finds the listing taken. */
const WAIT_MS = 15_000;
/** The sweep leaves a listing alone for this long after its last event. */
const SWEEP_AFTER_MS = 10 * MINUTE_MS;
const MAX_ERROR = 200;

/** One job at a time sends the prices of a listing. */
interface Lease {
  listingId: string;
  /** Marks the lease as this job's. Changes when it is renewed. */
  until: Date;
  /** The database's time and this process's when the job started, to tell the time without asking. */
  startedAt: Date;
  startedMs: number;
  /** Whether a call was made, so that a price may be on its way. */
  hasSent: boolean;
}

/** A price as text, on its way to the marketplace. */
interface SentPrice {
  id: string;
  externalSkuId: string;
  priceMyr: string;
}

/** Sends the prices of a listing to its marketplace. */
@Injectable()
export class PricePushHandler implements OnModuleInit {
  private readonly logger = new Logger(PricePushHandler.name);

  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly adapters: ChannelAdapters,
    private readonly handlers: OutboxHandlers,
    private readonly outbox: OutboxService,
    private readonly sweeper: Sweeper,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('listing.prices_changed', (id, eventId) =>
      this.handle(id, eventId),
    );
    this.sweeper.register('price-pushes', {
      type: 'listing.prices_changed',
      due: async () => {
        const now = await this.clock.now(this.db);
        return unpushedListings(new Date(now.getTime() - SWEEP_AFTER_MS));
      },
    });
  }

  private async handle(listingId: string, eventId: string): Promise<void> {
    const lease = await this.claim(listingId);
    if (lease === 'TAKEN') {
      return this.throwUnlessReplaced(
        listingId,
        eventId,
        new RetryLater(WAIT_MS, 'another job is sending the prices of this listing'),
      );
    }
    if (!lease) return;
    let failure: RetryLater | UnrecoverableError | null;
    try {
      failure = await this.send(lease);
    } catch (error) {
      await this.release(lease).catch(() => {});
      if (!(error instanceof LeaseLostError)) throw error;
      // The other job reads the same prices as this one would, and sends them all.
      this.logger.warn(`Listing ${listingId}: ${error.message}`);
      return;
    }
    if (!failure) return;
    if (failure instanceof UnrecoverableError) {
      this.logger.error(`Listing ${listingId}: prices were not sent, ${failure.message}`);
      throw failure;
    }
    this.logger.warn(`Listing ${listingId}: prices have to wait: ${failure.message}`);
    await this.throwUnlessReplaced(listingId, eventId, failure);
  }

  /** Null if nothing may be sent for this listing. */
  private async claim(listingId: string): Promise<Lease | 'TAKEN' | null> {
    // Before the other, so that the lease never seems to last longer than it does.
    const startedMs = this.clock.monotonic();
    const now = await this.clock.now(this.db);
    const until = new Date(now.getTime() + LEASE_MS);
    const { count } = await this.db.listing.updateMany({
      where: {
        ...pushable(listingId),
        OR: [{ pushLeasedUntil: null }, { pushLeasedUntil: { lte: now } }],
      },
      data: { pushLeasedUntil: until },
    });
    if (count === 1) return { listingId, until, startedAt: now, startedMs, hasSent: false };
    return (await this.db.listing.count({ where: pushable(listingId) })) === 1 ? 'TAKEN' : null;
  }

  /** Returns what the job has to throw. The lease has ended by then, or is held for a while. */
  private async send(lease: Lease): Promise<RetryLater | UnrecoverableError | null> {
    // Read after the claim, so that these are newer than anything that was sent before.
    const book = await readPriceBook(this.db, [lease.listingId]);
    const [listing] = book.listings;
    const prices = (listing && !listing.limitBreach ? listing.variations : [])
      .filter(isDue)
      .map((variation): SentPrice => ({
        id: variation.id,
        externalSkuId: variation.externalSkuId,
        priceMyr: toText(priceOf(book.setting, variation)),
      }));
    if (!listing || prices.length === 0) {
      await this.release(lease);
      return null;
    }
    lease.hasSent = true;
    const results = await this.adapters
      .of(listing.channel as Marketplace)
      .updatePrices(listing.externalItemId!, prices, () => this.renew(lease));
    return this.save(lease, prices, results);
  }

  /**
   * Prices that changed during the call are left as they are, and sent again by a new event. Even if
   * the new one is what was accepted last: the marketplace has another one by now.
   */
  private save(
    lease: Lease,
    prices: SentPrice[],
    results: PriceResult[],
  ): Promise<RetryLater | UnrecoverableError | null> {
    const { listingId, until, startedAt } = lease;
    // Of any price: also one that an edit has overtaken may still arrive.
    const isHeld = results.some(({ outcome }) => outcome === 'NO_ANSWER');
    return this.db.runInTransaction(async (tx) => {
      await lockListings(tx, [listingId]);
      const { pushLeasedUntil, pushFailingSince } = await tx.listing.findUniqueOrThrow({
        where: { id: listingId },
        select: { pushLeasedUntil: true, pushFailingSince: true },
      });
      if (pushLeasedUntil?.getTime() !== until.getTime()) throw new LeaseLostError();

      const book = await readPriceBook(tx, [listingId]);
      const due = (book.listings[0] as PricedListing | undefined)?.variations.filter(isDue) ?? [];
      const current = new Map(due.map((each) => [each.id, toText(priceOf(book.setting, each))]));
      const rows = prices.flatMap((price, index) =>
        current.get(price.id) === price.priceMyr ? [{ ...price, ...results[index]! }] : [],
      );
      const unanswered = rows.find(({ outcome }) => outcome === 'NO_ANSWER');
      const failingSince = unanswered ? (pushFailingSince ?? startedAt) : null;
      const failure = unanswered
        ? tryLater(
            new MarketplaceError('prices', unanswered.error ?? 'no answer'),
            startedAt.getTime() - failingSince!.getTime(),
          )
        : null;
      const hasGivenUp = failure instanceof UnrecoverableError;

      await saveResults(
        tx,
        rows.map(({ id, priceMyr, outcome, error }) => {
          const isTaken = outcome === 'TAKEN';
          const isOpen = outcome === 'NO_ANSWER' && !hasGivenUp;
          const reason = outcome === 'NO_ANSWER' && hasGivenUp ? failure.message : error;
          return {
            id,
            status: isTaken ? 'SYNCED' : isOpen ? 'PENDING' : 'FAILED',
            accepted: isTaken ? priceMyr : null,
            error: isTaken ? null : (reason ?? 'refused').slice(0, MAX_ERROR),
          };
        }),
      );
      await tx.listing.update({
        where: { id: listingId },
        data: {
          pushLeasedUntil: isHeld ? this.fromNow(lease, NO_ANSWER_HOLD_MS) : null,
          pushFailingSince: hasGivenUp ? null : failingSince,
        },
      });
      const saved = new Set(rows.map(({ id }) => id));
      // Changed since they were read. A job for that may have come and gone while this one ran.
      if (due.some(({ id }) => !saved.has(id))) {
        await this.outbox.add(tx, [{ type: 'listing.prices_changed', entityId: listingId }]);
      }
      return failure instanceof RetryLater
        ? new RetryLater(Math.max(failure.delayMs, NO_ANSWER_HOLD_MS), failure.message)
        : failure;
    });
  }

  private async throwUnlessReplaced(
    listingId: string,
    eventId: string,
    failure: RetryLater,
  ): Promise<void> {
    if (await hasNewerEvent(this.db, 'listing.prices_changed', listingId, eventId)) return;
    throw failure;
  }

  /** Changes `lease` if less than half of it is left. Throws if another job has taken over. */
  private async renew(lease: Lease): Promise<void> {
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
  private async release(lease: Lease): Promise<void> {
    await this.db.listing.updateMany({
      where: { id: lease.listingId, pushLeasedUntil: lease.until },
      data: { pushLeasedUntil: lease.hasSent ? this.fromNow(lease, NO_ANSWER_HOLD_MS) : null },
    });
  }

  /** The database's time in `ms` from now, without a statement. */
  private fromNow({ startedAt, startedMs }: Lease, ms: number): Date {
    return new Date(Math.round(startedAt.getTime() + this.clock.monotonic() - startedMs + ms));
  }
}

class LeaseLostError extends Error {
  constructor() {
    super('sending its prices took longer than the lease, and another job has taken over');
  }
}

const pushable = (id: string) =>
  ({
    id,
    status: 'LIVE',
    limitBreach: false,
    channel: { not: 'WEBSITE' },
    externalItemId: { not: null },
  }) satisfies Prisma.ListingWhereInput;

/**
 * PENDING decides, not whether the price is the last accepted one: after a call without an answer,
 * or one that an edit overtook, the marketplace can have another price than that.
 */
const isDue = (
  variation: PricedVariation,
): variation is PricedVariation & { externalSkuId: string } =>
  variation.pushStatus === 'PENDING' && variation.externalSkuId !== null;

async function saveResults(
  tx: Tx,
  rows: { id: string; status: string; accepted: string | null; error: string | null }[],
): Promise<void> {
  await tx.$executeRaw`
    UPDATE "ListingVariation" v SET "pushStatus" = new.status::"PushStatus",
      "lastPushedPriceMyr" = COALESCE(new.accepted::numeric, v."lastPushedPriceMyr"),
      "pushError" = new.error, "updatedAt" = now()
    FROM unnest(${rows.map(({ id }) => id)}::uuid[], ${rows.map(({ status }) => status)}::text[],
      ${rows.map(({ accepted }) => accepted)}::text[], ${rows.map(({ error }) => error)}::text[])
      AS new(id, status, accepted, error)
    WHERE v.id = new.id`;
}

/** Those with prices that the marketplace doesn't have yet, and that no recent job is about. */
const unpushedListings = (lastEventBefore: Date) => Prisma.sql`
  SELECT l.id::text AS "entityId" FROM "Listing" l
  WHERE l.status = 'LIVE' AND NOT l."limitBreach" AND l.channel <> 'WEBSITE'
    AND l."externalItemId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM "ListingVariation" v
      WHERE v."listingId" = l.id AND v."pushStatus" = 'PENDING'
        AND v.active AND v."externalSkuId" IS NOT NULL)
    AND NOT EXISTS (
      SELECT 1 FROM "OutboxEvent" recent
      WHERE recent."entityId" = l.id::text AND recent.type = 'listing.prices_changed'
        AND recent."createdAt" > ${lastEventBefore}::timestamptz)`;

/** For the worker only. */
@Module({
  imports: [ClockModule, OutboxModule, ChannelsModule],
  providers: [PricePushHandler],
})
export class PricePushModule {}
