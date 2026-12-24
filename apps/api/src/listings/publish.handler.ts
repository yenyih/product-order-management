import { type Channel, toText } from '@esim/domain';
import { Injectable, Logger, Module, type OnModuleInit } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { AuditModule } from '../audit/audit.module.js';
import { AuditService } from '../audit/audit.service.js';
import {
  hasAllSkus,
  ListingRefusedError,
  type ListingRef,
  type Marketplace,
  MarketplaceError,
  type PublishedItem,
  type PublishInput,
} from '../channels/channel-adapter.js';
import { ChannelAdapters, ChannelsModule } from '../channels/channels.module.js';
import {
  type Lease,
  LeaseLostError,
  ListingLeases,
  NO_ANSWER_HOLD_MS,
  requireLease,
  WAIT_MS,
} from '../channels/listing-leases.js';
import { tryLater } from '../channels/try-later.js';
import { Clock, ClockModule } from '../clock.js';
import { lockListings } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import { type Listing, Prisma } from '../generated/prisma/client.js';
import { OutboxHandlers, RetryLater } from '../outbox/handlers.js';
import { hasNewerEvent } from '../outbox/newer-event.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { Sweeper } from '../outbox/sweeper.js';
import { lockPricing, priceOf, readPriceBook } from '../pricing/price-book.js';
import { describeListing } from './listing-description.js';
import { readContents, type StoredContents } from './listing-store.js';

const TYPE = 'listing.publish_requested';
/** The sweep leaves a listing alone for this long after its last event. */
const SWEEP_AFTER_MS = 10 * 60_000;
/** How long a marketplace may take to show a new item in its lookup, as far as we count on it. */
const LOOK_AGAIN_MS = 10 * 60_000;
const MAX_ERROR = 300;

/** What a job has to throw, if anything. Everything is saved by then. */
type Failure = RetryLater | UnrecoverableError | null;

/** A listing as it was when the job started. */
interface Job {
  listing: Listing;
  contents: StoredContents;
  ref: ListingRef;
}

/** Brings a marketplace to the state that our listing is in. */
@Injectable()
export class PublishHandler implements OnModuleInit {
  private readonly logger = new Logger(PublishHandler.name);

  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly adapters: ChannelAdapters,
    private readonly leases: ListingLeases,
    private readonly audit: AuditService,
    private readonly handlers: OutboxHandlers,
    private readonly outbox: OutboxService,
    private readonly sweeper: Sweeper,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler(TYPE, (id, eventId) => this.handle(id, eventId));
    this.sweeper.register('listings', {
      type: TYPE,
      due: async () => {
        const now = await this.clock.now(this.db);
        return unfinishedListings(new Date(now.getTime() - SWEEP_AFTER_MS));
      },
    });
  }

  private async handle(listingId: string, eventId: string): Promise<void> {
    const lease = await this.leases.claim(unfinished(listingId));
    if (lease === 'TAKEN') {
      const failure = new RetryLater(WAIT_MS, 'another job is busy with this listing');
      return this.throwUnlessReplaced(listingId, eventId, failure);
    }
    if (!lease) return;
    let failure: Failure;
    try {
      failure = await this.work(lease);
    } catch (error) {
      await this.leases.release(lease).catch(() => {});
      if (!(error instanceof LeaseLostError)) throw error;
      // The other job works from the same state as this one would.
      this.logger.warn(`Listing ${listingId}: ${error.message}`);
      return;
    }
    if (!failure) return;
    if (failure instanceof UnrecoverableError) {
      this.logger.error(`Listing ${listingId}: ${failure.message}`);
      throw failure;
    }
    this.logger.warn(`Listing ${listingId} has to wait: ${failure.message}`);
    await this.throwUnlessReplaced(listingId, eventId, failure);
  }

  private async work(lease: Lease): Promise<Failure> {
    // Read after the claim, so that nothing newer was sent before.
    const listing = await this.db.listing.findUniqueOrThrow({ where: { id: lease.listingId } });
    const contents = await readContents(this.db, listing.id);
    const { id: listingId, externalItemId } = listing;
    const ref = { listingId, externalItemId, skus: contents.variations.map(({ sku }) => sku) };
    const job: Job = { listing, contents, ref };
    switch (listing.status) {
      case 'PUBLISHING':
        return this.publish(lease, job);
      case 'LIVE':
        return this.sendTitle(lease, job);
      default:
        return this.takeOffSale(lease, job);
    }
  }

  // ---------------------------------------------------------------- Publishing

  private async publish(lease: Lease, job: Job): Promise<Failure> {
    const input = await this.inputOf(job);
    const adapter = this.adapters.of(job.listing.channel as Marketplace);
    lease.hasSent = true;
    let item: PublishedItem;
    try {
      // First of all: an earlier try may have made it without telling us.
      const found = await adapter.findListing(job.ref);
      if (job.listing.limitBreach && !(found && hasAllSkus(job.contents.variations, found.skus))) {
        // Since a new cost. Nobody has seen these prices yet, so they don't have to start.
        return await this.refuse(lease, job, 'its prices now break a limit of the channel');
      }
      if (!found && this.mayStillAppear(lease, job)) {
        const reason = 'an earlier try may have made the item, which is not found yet';
        return await this.postpone(lease, job, new MarketplaceError('lookup', reason));
      }
      await this.leases.renew(lease);
      item = await adapter.publishListing(input, found, (id) => this.keepItemId(lease, id));
    } catch (error) {
      if (!(error instanceof MarketplaceError)) throw error;
      if (error instanceof ListingRefusedError && !(await this.mayExist(job))) {
        return this.refuse(lease, job, reasonFor(error));
      }
      return this.postpone(lease, job, error);
    }
    return this.saveLive(lease, job, input, item);
  }

  /** For a while after the first try without an answer: sending it again could make a second item. */
  private mayStillAppear({ startedAt }: Lease, { listing }: Job): boolean {
    const since = listing.marketplaceFailingSince;
    return since !== null && startedAt.getTime() - since.getTime() < LOOK_AGAIN_MS;
  }

  private async inputOf({ listing, contents }: Job): Promise<PublishInput> {
    const [book, destination, products] = await Promise.all([
      readPriceBook(this.db, [listing.id]),
      this.db.destination.findUniqueOrThrow({ where: { id: listing.destinationId } }),
      this.db.$queryRaw<Parameters<typeof describeListing>[1]>`
        SELECT p."usageDays", p."validityDays", p."dataGb", p.raw->>'activeType' AS activation
        FROM "ListingVariation" v JOIN "ProviderProduct" p ON p.id = v."productId"
        WHERE v."listingId" = ${listing.id}::uuid AND v.active`,
    ]);
    const priced = new Map(
      book.listings[0]!.variations.map((each) => [each.id, toText(priceOf(book.setting, each))]),
    );
    const { options1, options2, variations } = contents;
    const isUsed1 = new Set(variations.map(({ option1 }) => option1));
    const isUsed2 = new Set(variations.map(({ option2 }) => option2));
    const about = {
      destination: destination.name,
      countryCodes: destination.countryCodes,
      productType: listing.productType,
    };
    return {
      listingId: listing.id,
      title: listing.title,
      description: describeListing(about, products),
      tier1Name: listing.tier1Name,
      tier2Name: listing.tier2Name,
      options1: options1.filter((label) => isUsed1.has(label)),
      options2: options2.filter((label) => isUsed2.has(label)),
      variations: variations.map(({ id, sku, option1, option2 }) => ({
        sku,
        option1,
        option2,
        priceMyr: priced.get(id)!,
      })),
    };
  }

  /** So that the next try needs no search, which may not know the item yet. */
  private async keepItemId(lease: Lease, externalItemId: string): Promise<void> {
    await this.leases.renew(lease);
    const { count } = await this.db.listing.updateMany({
      where: { id: lease.listingId, pushLeasedUntil: lease.until },
      data: { externalItemId },
    });
    if (count === 0) throw new LeaseLostError();
  }

  /**
   * After a refusal: that can also mean that our SKUs are there already, from a try that got no
   * answer. If the lookup fails, nobody knows.
   */
  private async mayExist({ listing, ref }: Job): Promise<boolean> {
    const adapter = this.adapters.of(listing.channel as Marketplace);
    try {
      const found = await adapter.findListing(ref);
      return found !== null && Object.keys(found.skus).length > 0;
    } catch (error) {
      if (error instanceof MarketplaceError) return true;
      throw error;
    }
  }

  private saveLive(
    lease: Lease,
    job: Job,
    { variations: sent }: PublishInput,
    item: PublishedItem,
  ): Promise<Failure> {
    return this.save(lease, job, async (tx) => {
      const { id } = job.listing;
      const book = await readPriceBook(tx, [id]);
      const [listing] = book.listings;
      const sentPrices = new Map(sent.map(({ sku, priceMyr }) => [sku, priceMyr]));
      const rows = listing!.variations.map((variation) => {
        const priceMyr = item.hasSentPrices ? sentPrices.get(variation.sku)! : null;
        const isCurrent = priceMyr === toText(priceOf(book.setting, variation));
        return { id: variation.id, skuId: item.skus[variation.sku]!, priceMyr, isCurrent };
      });
      await tx.$executeRaw`
        UPDATE "ListingVariation" v SET "externalSkuId" = new.sku_id,
          "lastPushedPriceMyr" = new.price::numeric, "pushError" = NULL, "updatedAt" = now(),
          "pushStatus" = (CASE WHEN new.is_current THEN 'SYNCED' ELSE 'PENDING' END)::"PushStatus"
        FROM unnest(${rows.map((row) => row.id)}::uuid[], ${rows.map((row) => row.skuId)}::text[],
          ${rows.map((row) => row.priceMyr)}::text[],
          ${rows.map((row) => row.isCurrent)}::boolean[]) AS new(id, sku_id, price, is_current)
        WHERE v.id = new.id`;
      await tx.listing.update({
        where: { id },
        data: {
          status: 'LIVE',
          externalItemId: item.externalItemId,
          pushFailingSince: null,
          ...SYNCED,
        },
      });
      // Changed while it was being published, or sent by an earlier try that we know nothing of.
      if (rows.some(({ isCurrent }) => !isCurrent)) {
        await this.outbox.add(tx, [{ type: 'listing.prices_changed', entityId: id }]);
      }
      return null;
    });
  }

  // ---------------------------------------------------------------- Changes

  private async sendTitle(lease: Lease, job: Job): Promise<Failure> {
    const { id, channel, title, externalItemId } = job.listing;
    lease.hasSent = true;
    try {
      await this.adapters.of(channel as Marketplace).changeTitle(externalItemId!, title);
    } catch (error) {
      if (!(error instanceof MarketplaceError)) throw error;
      if (!(error instanceof ListingRefusedError)) return this.postpone(lease, job, error);
      const reason = reasonFor(error);
      return this.save(lease, job, async (tx) => {
        await tx.listing.update({ where: { id }, data: failedWith(reason) });
        await this.record(tx, id, 'listing.refused', reason);
        return null;
      });
    }
    return this.save(lease, job, async (tx) => {
      await tx.listing.update({ where: { id }, data: SYNCED });
      return null;
    });
  }

  /**
   * No error is final here, not even a refusal: the item is still on sale. Nobody may have told us
   * its id, so it is looked up.
   */
  private async takeOffSale(lease: Lease, job: Job): Promise<Failure> {
    const { id, channel } = job.listing;
    const adapter = this.adapters.of(channel as Marketplace);
    let { externalItemId } = job.listing;
    lease.hasSent = true;
    try {
      const found = await adapter.findListing(job.ref);
      externalItemId = found?.externalItemId ?? externalItemId;
      if (!externalItemId) return await this.lookAgain(lease, job);
      if (found?.state !== 'OFF_SALE') {
        await this.leases.renew(lease);
        await adapter.takeOffSale(externalItemId);
      }
    } catch (error) {
      if (!(error instanceof MarketplaceError)) throw error;
      return this.postpone(lease, job, error);
    }
    return this.save(lease, job, async (tx) => {
      await tx.listing.update({ where: { id }, data: { externalItemId, ...SYNCED } });
      return null;
    });
  }

  /** An item that was just made may not be found yet. So it has to be missing twice. */
  private lookAgain(lease: Lease, job: Job): Promise<Failure> {
    const { id, marketplaceFailingSince: since } = job.listing;
    const age = since ? lease.startedAt.getTime() - since.getTime() : 0;
    return this.save(lease, job, async (tx) => {
      if (since && age >= LOOK_AGAIN_MS) {
        await tx.listing.update({ where: { id }, data: SYNCED });
        return null;
      }
      await tx.listing.update({
        where: { id },
        data: {
          marketplaceError: 'No item was found. We look once more to be sure',
          marketplaceFailingSince: since ?? lease.startedAt,
          pushLeasedUntil: null,
        },
      });
      return new RetryLater(LOOK_AGAIN_MS - age, 'no item was found');
    });
  }

  // ---------------------------------------------------------------- How it ended

  /** The marketplace won't have it: staff have to change it, and its products are free meanwhile. */
  private refuse(lease: Lease, job: Job, reason: string): Promise<Failure> {
    return this.save(lease, job, async (tx) => {
      const { id } = job.listing;
      await tx.$executeRaw`
        UPDATE "ListingVariation" SET active = false, "updatedAt" = now()
        WHERE "listingId" = ${id}::uuid AND active`;
      await tx.listing.update({
        where: { id },
        data: { ...failedWith(reason), status: 'DRAFT', limitBreach: false },
      });
      await this.record(tx, id, 'listing.refused', reason);
      this.logger.warn(`Listing ${id} was refused`);
      return null;
    }, { changesVariations: true });
  }

  /** No answer: tried again for 24 hours. */
  private postpone(lease: Lease, job: Job, error: MarketplaceError): Promise<Failure> {
    return this.save(lease, job, async (tx) => {
      const { id, marketplaceFailingSince } = job.listing;
      const since = marketplaceFailingSince ?? lease.startedAt;
      const failure = tryLater(error, lease.startedAt.getTime() - since.getTime());
      const pushLeasedUntil = this.leases.heldUntil(lease);
      const reason = reasonFor(error);
      if (failure instanceof UnrecoverableError) {
        const last = `Given up after 24 hours: ${reason}`;
        await tx.listing.update({ where: { id }, data: { ...failedWith(last), pushLeasedUntil } });
        await this.record(tx, id, 'listing.given_up', last);
        return failure;
      }
      await tx.listing.update({
        where: { id },
        data: { marketplaceError: textOf(reason), marketplaceFailingSince: since, pushLeasedUntil },
      });
      return new RetryLater(Math.max(failure.delayMs, NO_ANSWER_HOLD_MS), failure.message);
    }, { isUnanswered: true });
  }

  /**
   * Saves what came of the job, unless staff have changed the listing meanwhile. Then what was sent
   * is out of date, and a new job sends the rest.
   */
  private save(
    lease: Lease,
    { listing: before }: Job,
    work: (tx: Tx) => Promise<Failure>,
    { changesVariations = false, isUnanswered = false } = {},
  ): Promise<Failure> {
    return this.db.runInTransaction(async (tx) => {
      if (changesVariations) await lockPricing(tx);
      await lockListings(tx, [before.id]);
      const now = await tx.listing.findUniqueOrThrow({ where: { id: before.id } });
      requireLease(lease, now.pushLeasedUntil);
      if (now.version === before.version) return work(tx);
      await tx.listing.update({
        where: { id: before.id },
        data: { pushLeasedUntil: isUnanswered ? this.leases.heldUntil(lease) : null },
      });
      await this.outbox.add(tx, [{ type: TYPE, entityId: before.id }]);
      return null;
    });
  }

  private record(tx: Tx, id: string, action: string, reason: string): Promise<void> {
    return this.audit.record(tx, [
      { actorId: null, action, entity: 'Listing', entityId: id, before: null, after: { reason } },
    ]);
  }

  private async throwUnlessReplaced(
    listingId: string,
    eventId: string,
    failure: RetryLater,
  ): Promise<void> {
    if (await hasNewerEvent(this.db, TYPE, listingId, eventId)) return;
    throw failure;
  }
}

const SYNCED = {
  marketplaceStatus: 'SYNCED',
  marketplaceError: null,
  marketplaceFailingSince: null,
  pushLeasedUntil: null,
} as const;

const textOf = (reason: string) => reason.slice(0, MAX_ERROR);

const failedWith = (reason: string) =>
  ({
    marketplaceStatus: 'FAILED',
    marketplaceError: textOf(reason),
    marketplaceFailingSince: null,
    pushLeasedUntil: null,
  }) as const;

/** For staff, with the marketplace's own words. */
const reasonFor = ({ message, detail }: MarketplaceError) =>
  detail ? `${message} (${detail})` : message;

const unfinished = (id: string) =>
  ({
    id,
    channel: { not: 'WEBSITE' as Channel },
    status: { not: 'DRAFT' },
    marketplaceStatus: 'PENDING',
  }) satisfies Prisma.ListingWhereInput;

/** Those that no recent job is about. */
const unfinishedListings = (lastEventBefore: Date) => Prisma.sql`
  SELECT l.id::text AS "entityId" FROM "Listing" l
  WHERE l."marketplaceStatus" = 'PENDING' AND l.status <> 'DRAFT' AND l.channel <> 'WEBSITE'
    AND NOT EXISTS (
      SELECT 1 FROM "OutboxEvent" recent
      WHERE recent."entityId" = l.id::text AND recent.type = ${TYPE}
        AND recent."createdAt" > ${lastEventBefore}::timestamptz)`;

/** For the worker only. */
@Module({
  imports: [ClockModule, OutboxModule, ChannelsModule, AuditModule],
  providers: [PublishHandler],
})
export class PublishModule {}
