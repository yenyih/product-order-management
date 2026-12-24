import { type Channel, toText } from '@esim/domain';
import { Injectable, Logger, Module, type OnModuleInit } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { AuditModule } from '../audit/audit.module.js';
import { AuditService } from '../audit/audit.service.js';
import {
  type ChannelAdapter,
  ItemExistsError,
  ListingRefusedError,
  type ListingRef,
  type Marketplace,
  MarketplaceError,
  type MarketplaceItem,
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
import { inOrder } from '../channels/wire.js';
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
/** Of several items, how many are named. */
const MAX_NAMED = 5;
const BREACH_WITH_ITEM =
  'Its prices now break a limit of the channel, and the marketplace already has its item. Fix the ' +
  'prices and sync, or archive the listing, which takes the item off sale';

/** What a job has to throw, if anything. Everything is saved by then. */
type Failure = RetryLater | UnrecoverableError | null;

/** A listing as it was when the job started. */
interface Job {
  listing: Listing;
  contents: StoredContents;
  ref: ListingRef;
  /** For staff, if a lookup has found more than one item. Stands before any other reason. */
  duplicates: string | null;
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
    const job: Job = { listing, contents, ref, duplicates: null };
    switch (listing.status) {
      case 'PUBLISHING':
        return this.publish(lease, job);
      case 'LIVE':
        return this.update(lease, job);
      default:
        return this.takeOffSale(lease, job);
    }
  }

  // ---------------------------------------------------------------- Publishing

  /**
   * An item may exist from the moment that a create is sent, whatever we hear of it. Until ten
   * minutes later, when a lookup would show it, nothing is created and the listing keeps its
   * products. The same goes for as long as the marketplace says that there is one.
   */
  private async publish(lease: Lease, job: Job): Promise<Failure> {
    const input = await this.inputOf(job);
    const { limitBreach, isSaidToExist } = job.listing;
    lease.hasSent = true;
    let found: MarketplaceItem | null;
    let item: PublishedItem;
    /** Whether there is an item, so that a refusal is about something else than creating it. */
    let isMade = false;
    try {
      // First of all: an earlier try may have made it without telling us.
      found = await this.lookUp(lease, job);
      isMade = found !== null;
      if (found) {
        const problem = limitBreach ? BREACH_WITH_ITEM : misfitOf(input, found);
        if (problem) return await this.hold(lease, job, found.externalItemId, problem);
      } else {
        if (isSaidToExist) return await this.postpone(lease, job, saidToExist());
        if (wasJustCreated(lease, job)) {
          const reason = 'an earlier try may have made the item, which is not found yet';
          return await this.postpone(lease, job, new MarketplaceError('lookup', reason));
        }
        if (limitBreach) {
          // Since a new cost. Nobody has seen these prices yet, so they don't have to start.
          return await this.refuse(lease, job, 'its prices now break a limit of the channel');
        }
      }
      await this.leases.renew(lease);
      // The first call then creates the item.
      if (!found) {
        // Saved before the call: whatever happens afterwards, it is known that it was sent.
        await this.saveNow(lease, { createSentAt: this.leases.now(lease) });
      }
      item = await this.adapterOf(job).publishListing(input, found, (id) => {
        isMade = true;
        job.ref.externalItemId = id;
        return this.keepItemId(lease, id);
      });
    } catch (error) {
      if (!(error instanceof MarketplaceError)) throw error;
      if (error instanceof ListingRefusedError && !(await this.mayExist(lease, job, isMade))) {
        return this.refuse(lease, job, reasonFor(error), { isCreateRefused: !isMade });
      }
      if (error instanceof ItemExistsError) await this.saveNow(lease, { isSaidToExist: true });
      return this.postpone(lease, job, error);
    }
    return this.saveLive(lease, job, input, item, found !== null);
  }

  private adapterOf({ listing }: Job): ChannelAdapter {
    return this.adapters.of(listing.channel as Marketplace);
  }

  /** There should be one item at most. If not, that is logged once, and shown to staff. */
  private async lookUp(lease: Lease, job: Job): Promise<MarketplaceItem | null> {
    const found = await this.adapterOf(job).findListing(job.ref);
    if (found && job.listing.isSaidToExist) {
      // With its id, so that it is found from now on.
      const { externalItemId } = found;
      await this.saveNow(lease, { isSaidToExist: false, externalItemId });
    }
    if (!found || found.duplicates.length === 0) return found;
    const { id, marketplaceError } = job.listing;
    const ids = allOf(found).map(({ externalItemId }) => externalItemId).sort();
    const named = ids.length > MAX_NAMED ? [...ids.slice(0, MAX_NAMED), 'more'] : ids;
    const text = `The marketplace has ${ids.length} items for this listing: ${named.join(', ')}`;
    if (job.duplicates !== text && !marketplaceError?.startsWith(text)) {
      this.logger.warn(`Listing ${id} has ${ids.length} items at the marketplace`);
    }
    job.duplicates = text;
    return found;
  }

  /** In a statement of its own, so that it lasts whatever becomes of the job. */
  private async saveNow(
    lease: Lease,
    data: Pick<
      Prisma.ListingUpdateManyMutationInput,
      'createSentAt' | 'externalItemId' | 'isSaidToExist'
    >,
  ): Promise<void> {
    const { count } = await this.db.listing.updateMany({
      where: { id: lease.listingId, pushLeasedUntil: lease.until },
      data,
    });
    if (count === 0) throw new LeaseLostError();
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
   * After a refusal: whether there is an item all the same that is on sale, or could be. A Shopee
   * item without variations isn't: it was made by us, and stays off sale until it is completed. If
   * the lookup fails, nobody knows.
   */
  private async mayExist(lease: Lease, job: Job, isMade: boolean): Promise<boolean> {
    try {
      const found = await this.lookUp(lease, job);
      if (!found) return false;
      return !isMade || found.state !== 'OFF_SALE' || Object.keys(found.skus).length > 0;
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
    wasFound: boolean,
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
          marketplaceError: job.duplicates,
          // It may have an older title, and there may be more than one.
          ...(wasFound && { marketplaceStatus: 'PENDING' }),
        },
      });
      if (wasFound) await this.outbox.add(tx, [{ type: TYPE, entityId: id }]);
      // Changed while it was being published, or sent by an earlier try that we know nothing of.
      if (rows.some(({ isCurrent }) => !isCurrent)) {
        await this.outbox.add(tx, [{ type: 'listing.prices_changed', entityId: id }]);
      }
      return null;
    });
  }

  // ---------------------------------------------------------------- Changes

  /** Sends the title. If our item is on sale, any further one is taken off sale. */
  private async update(lease: Lease, job: Job): Promise<Failure> {
    const { id, title } = job.listing;
    const externalItemId = job.listing.externalItemId!;
    lease.hasSent = true;
    let refusal: ListingRefusedError | null;
    let state: MarketplaceItem['state'] | undefined;
    try {
      refusal = await this.adapterOf(job)
        .changeTitle(externalItemId, title)
        .then(() => null, refusalOnly);
      await this.leases.renew(lease);
      const all = allOf(await this.lookUp(lease, job));
      state = all.find((item) => item.externalItemId === externalItemId)?.state;
      if (state === 'ON_SALE') {
        const others = all.filter((item) => item.externalItemId !== externalItemId);
        const failure = await this.takeAllOffSale(lease, job, onSale(others));
        if (failure) return await this.postpone(lease, job, failure);
      }
    } catch (error) {
      if (!(error instanceof MarketplaceError)) throw error;
      return this.postpone(lease, job, error);
    }
    return this.save(lease, job, async (tx) => {
      if (refusal) {
        const reason = reasonFor(refusal);
        await tx.listing.update({ where: { id }, data: failedWith(textOf(job, reason)) });
        await this.record(tx, id, 'listing.refused', reason);
        return null;
      }
      const marketplaceError = job.duplicates && textOf(job, standingOf(externalItemId, state));
      await tx.listing.update({ where: { id }, data: { ...SYNCED, marketplaceError } });
      return null;
    });
  }

  /**
   * No error is final here, not even a refusal: the item is still on sale. The one that we know
   * comes first, so that it doesn't wait for a search. Nobody may have told us of it, or of others,
   * so they are looked up.
   */
  private async takeOffSale(lease: Lease, job: Job): Promise<Failure> {
    const { id, externalItemId: knownId, isSaidToExist } = job.listing;
    const isKnown = (item: { externalItemId: string }) => item.externalItemId === knownId;
    lease.hasSent = true;
    let found: MarketplaceItem | null;
    let failure: MarketplaceError | null = null;
    try {
      failure = await this.takeAllOffSale(lease, job, knownId ? [knownId] : []);
      await this.leases.renew(lease);
      found = await this.lookUp(lease, job);
      const all = allOf(found);
      // It was off sale already, which some calls may refuse to do again.
      if (all.find(isKnown)?.state === 'OFF_SALE') failure = null;
      const others = onSale(all.filter((item) => !isKnown(item)));
      failure = (await this.takeAllOffSale(lease, job, others)) ?? failure;
    } catch (error) {
      if (!(error instanceof MarketplaceError)) throw error;
      return this.postpone(lease, job, failure ?? error);
    }
    if (failure) return this.postpone(lease, job, failure);
    if (!found) {
      if (isSaidToExist) return this.postpone(lease, job, saidToExist());
      if (!knownId || wasJustCreated(lease, job)) return this.lookAgain(lease, job);
    }
    return this.save(lease, job, async (tx) => {
      const externalItemId = found?.externalItemId ?? knownId;
      const marketplaceError = job.duplicates && textOf(job, 'None of them is on sale any more');
      await tx.listing.update({
        where: { id },
        data: { ...SYNCED, externalItemId, marketplaceError },
      });
      return null;
    });
  }

  /** Tries all of them, also if one fails. Returns the first error. */
  private async takeAllOffSale(
    lease: Lease,
    job: Job,
    itemIds: string[],
  ): Promise<MarketplaceError | null> {
    const errors = await inOrder(itemIds, async (itemId) => {
      await this.leases.renew(lease);
      return this.adapterOf(job)
        .takeOffSale(itemId)
        .then(() => null, marketplaceErrorOnly);
    });
    return errors.find((error) => error !== null) ?? null;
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
  private refuse(
    lease: Lease,
    job: Job,
    reason: string,
    { isCreateRefused = false } = {},
  ): Promise<Failure> {
    return this.save(lease, job, async (tx) => {
      const { id } = job.listing;
      await tx.$executeRaw`
        UPDATE "ListingVariation" SET active = false, "updatedAt" = now()
        WHERE "listingId" = ${id}::uuid AND active`;
      await tx.listing.update({
        where: { id },
        data: {
          ...failedWith(textOf(job, reason)),
          status: 'DRAFT',
          limitBreach: false,
          ...(isCreateRefused && { createSentAt: null }),
        },
      });
      await this.record(tx, id, 'listing.refused', reason);
      this.logger.warn(`Listing ${id} was refused`);
      return null;
    }, { changesVariations: true });
  }

  /** There is an item that must not go live as it is. Its products stay taken until staff act. */
  private hold(
    lease: Lease,
    job: Job,
    externalItemId: string,
    reason: string,
  ): Promise<Failure> {
    return this.save(lease, job, async (tx) => {
      const { id } = job.listing;
      await tx.listing.update({
        where: { id },
        data: { ...failedWith(textOf(job, reason)), externalItemId },
      });
      await this.record(tx, id, 'listing.held', reason);
      this.logger.warn(`Listing ${id} has an item that staff have to look at`);
      return null;
    });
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
        await tx.listing.update({
          where: { id },
          data: { ...failedWith(textOf(job, last)), pushLeasedUntil },
        });
        await this.record(tx, id, 'listing.given_up', last);
        return failure;
      }
      await tx.listing.update({
        where: { id },
        data: {
          marketplaceError: textOf(job, reason),
          marketplaceFailingSince: since,
          pushLeasedUntil,
        },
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

/** What staff see. */
const textOf = ({ duplicates }: Job, reason: string) =>
  (duplicates ? `${duplicates}. ${reason}` : reason).slice(0, MAX_ERROR);

const failedWith = (marketplaceError: string) =>
  ({
    marketplaceStatus: 'FAILED',
    marketplaceError,
    marketplaceFailingSince: null,
    pushLeasedUntil: null,
  }) as const;

/** For staff, with the marketplace's own words. */
const reasonFor = ({ message, detail }: MarketplaceError) =>
  detail ? `${message} (${detail})` : message;

/** Whether an item may exist that a lookup made in this job doesn't show yet. */
const wasJustCreated = ({ startedAt }: Lease, { listing: { createSentAt } }: Job) =>
  createSentAt !== null && startedAt.getTime() - createSentAt.getTime() < LOOK_AGAIN_MS;

const saidToExist = () =>
  new MarketplaceError(
    'lookup',
    'the marketplace says that an item with these SKUs exists, but does not show it. Check at the ' +
      'marketplace whether it is on sale',
  );

/** How our own item of several stands, and so what became of the others. */
function standingOf(itemId: string, state: MarketplaceItem['state'] | undefined): string {
  if (state === 'ON_SALE') return `Only ${itemId} is on sale`;
  const words = { BLOCKED: 'is blocked by the marketplace', OFF_SALE: 'is off sale' };
  const standing = state ? words[state] : 'was not found';
  return `Our item ${itemId} ${standing}, so the others were left as they are`;
}

/** Why the item can't be this listing's, if so. One without any SKUs can still be completed. */
function misfitOf({ variations }: PublishInput, { skus }: MarketplaceItem): string | null {
  const theirs = Object.keys(skus);
  const ours = new Set(variations.map(({ sku }) => sku));
  if (theirs.length === 0) return null;
  if (theirs.length === ours.size && theirs.every((sku) => ours.has(sku))) return null;
  return (
    'The marketplace already has an item for this listing, but with other variations. Archive ' +
    'the listing, which takes the item off sale, and publish a new one'
  );
}

const allOf = (found: MarketplaceItem | null): MarketplaceItem['duplicates'] =>
  found ? [found, ...found.duplicates] : [];

/** The ids of those that are on sale, or may come back on sale. */
const onSale = (items: MarketplaceItem['duplicates']): string[] =>
  items.filter(({ state }) => state !== 'OFF_SALE').map(({ externalItemId }) => externalItemId);

function refusalOnly(error: unknown): ListingRefusedError {
  if (error instanceof ListingRefusedError) return error;
  throw error;
}

function marketplaceErrorOnly(error: unknown): MarketplaceError {
  if (error instanceof MarketplaceError) return error;
  throw error;
}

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
