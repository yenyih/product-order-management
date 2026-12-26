import type { Channel } from '@esim/domain';
import { HttpStatus, Injectable, Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock, ClockModule } from '../clock.js';
import { lockListings } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import type { Listing, ListingStatus } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import { check, notFound } from '../http/refusal.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { readLimits, readSetting } from '../pricing/price-book.js';
import { inPricingTurn } from '../pricing/pricing-turn.js';
import {
  figuresOf,
  type ListingContents,
  refusalToArchive,
  refusalToChangeLive,
  refusalToEdit,
  refusalToPublish,
  refusalToSync,
  type Violation,
  violationsOf,
} from './listing-rules.js';
import {
  readContents,
  readDestinationCode,
  readOffered,
  type StoredContents,
  writeContents,
} from './listing-store.js';

export interface SavedListing {
  id: string;
  version: number;
}

/** What staff do with listings. Whatever changes its contents takes `lockPricing` before its row. */
@Injectable()
export class ListingService {
  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  /**
   * What stands in the way of publishing `contents`, or of saving them if `listingId` is live. With
   * the figures. Saves nothing.
   */
  async validate(channel: Channel, contents: ListingContents, listingId: string | null = null) {
    const listing =
      listingId === null ? null : await this.db.listing.findUnique({ where: { id: listingId } });
    const sold =
      listing && isLiveOnWebsite(listing) ? (await readContents(this.db, listing.id)).variations : [];
    const { violations, prices, limits } = await this.examine(
      this.db,
      channel,
      contents,
      listingId,
      sold,
    );
    const optionCounts = [contents.options1.length, contents.options2.length];
    return { violations, optionCounts, ...figuresOf(prices, limits) };
  }

  /** A draft may be empty or break limits. Those count once it is published. */
  create(channel: Channel, contents: ListingContents, actorId: string): Promise<SavedListing> {
    return inPricingTurn(this.db, async (tx) => {
      await this.examine(tx, channel, contents, null);
      const { id, version } = await tx.listing.create({
        data: { ...columnsOf(contents), channel },
        select: { id: true, version: true },
      });
      await writeContents(tx, { id, channel, isOnSale: false }, contents);
      await this.audit.record(tx, [
        {
          actorId,
          action: 'listing.create',
          entity: 'Listing',
          entityId: id,
          before: null,
          after: { channel, ...summaryOf(contents) },
        },
      ]);
      return { id, version };
    });
  }

  /**
   * Replaces all of a listing's contents. `version` is the one that staff saw. A listing that is live
   * on the website has to stay publishable, and one that is live on a marketplace keeps all but its
   * title.
   */
  save(
    id: string,
    version: number,
    contents: ListingContents,
    actorId: string,
  ): Promise<SavedListing> {
    return inPricingTurn(this.db, async (tx) => {
      const listing = await this.lock(tx, id, version);
      check(refusalToEdit(listing));
      const { channel, status } = listing;
      const isLive = status === 'LIVE';
      const before = await readContents(tx, id);
      if (isLive) check(refusalToChangeLive(channel, before, contents));
      const sold = isLiveOnWebsite(listing) ? before.variations : [];
      const { products, violations } = await this.examine(tx, channel, contents, id, sold);
      const isTitleOnly = isLive && channel !== 'WEBSITE';
      if (isLive && !isTitleOnly) refuseViolations(violations);
      if (!isTitleOnly) await writeContents(tx, { id, channel, isOnSale: isLive }, contents);
      const isNewTitle = isTitleOnly && before.title !== contents.title;
      const saved = await tx.listing.update({
        where: { id },
        data: {
          ...columnsOf(contents),
          version: { increment: 1 },
          ...(isLive && !isTitleOnly && { limitBreach: false }),
          ...(isNewTitle && UNSENT),
        },
        select: { id: true, version: true },
      });
      if (isNewTitle) await this.tellMarketplace(tx, id);
      const codeOf = (productId: string) => products.get(productId)!.productCode;
      const { added, removed } = difference(before, contents, codeOf);
      await this.audit.record(tx, [
        {
          actorId,
          action: 'listing.save',
          entity: 'Listing',
          entityId: id,
          before: summaryOf(before),
          after: { ...summaryOf(contents), added, removed },
        },
      ]);
      return saved;
    });
  }

  /**
   * Puts a draft on sale: on the website at once, and elsewhere once the marketplace has created it.
   * The products are taken from now on, so of two drafts with the same one, only one gets through.
   */
  publish(
    id: string,
    version: number,
    actorId: string,
  ): Promise<SavedListing & { status: ListingStatus }> {
    return inPricingTurn(this.db, async (tx) => {
      const listing = await this.lock(tx, id, version);
      check(refusalToPublish(listing));
      const isWebsite = listing.channel === 'WEBSITE';
      // One that was given up is on sale already, as far as we know, and keeps its variations.
      if (listing.status === 'DRAFT') {
        const { violations } = await this.examine(tx, listing.channel, await readContents(tx, id), id);
        refuseViolations(violations);
        await tx.$executeRaw`
          UPDATE "ListingVariation" SET active = true, "updatedAt" = now(), "pushError" = NULL,
            "publishedAt" = COALESCE("publishedAt", now()), "lastPushedPriceMyr" = NULL,
            "pushStatus" = (CASE WHEN ${isWebsite}::boolean THEN 'SYNCED' ELSE 'PENDING' END)::"PushStatus"
          WHERE "listingId" = ${id}::uuid AND "removedAt" IS NULL`;
      }
      const status = isWebsite ? 'LIVE' : 'PUBLISHING';
      const saved = await tx.listing.update({
        where: { id },
        data: {
          status,
          version: { increment: 1 },
          ...(listing.status === 'DRAFT' && { limitBreach: false }),
          ...(!isWebsite && UNSENT),
        },
        select: { id: true, version: true, status: true },
      });
      await this.audit.record(tx, [
        {
          actorId,
          action: 'listing.publish',
          entity: 'Listing',
          entityId: id,
          before: { status: listing.status },
          after: { status },
        },
      ]);
      if (!isWebsite) await this.tellMarketplace(tx, id);
      return saved;
    });
  }

  /**
   * Ends a listing for good, and frees its products at once. If the marketplace has its item, or may
   * have it, a job takes that off sale.
   */
  archive(id: string, version: number, actorId: string): Promise<SavedListing> {
    return inPricingTurn(this.db, async (tx) => {
      const listing = await this.lock(tx, id, version);
      check(refusalToArchive(listing));
      const { channel, status, pushLeasedUntil, marketplaceStatus, externalItemId } = listing;
      if (status === 'PUBLISHING' && pushLeasedUntil && pushLeasedUntil > (await this.clock.now(tx))) {
        check({
          code: 'MARKETPLACE_BUSY',
          message: 'The marketplace is creating this listing right now. Try again in a minute',
        });
      }
      await tx.$executeRaw`
        UPDATE "ListingVariation" SET active = false, "updatedAt" = now()
        WHERE "listingId" = ${id}::uuid AND active`;
      const mayHaveItem =
        channel !== 'WEBSITE' &&
        (status !== 'DRAFT' || marketplaceStatus !== null || externalItemId !== null);
      const saved = await tx.listing.update({
        where: { id },
        data: {
          status: 'ARCHIVED',
          version: { increment: 1 },
          limitBreach: false,
          pushFailingSince: null,
          ...(mayHaveItem && UNSENT),
        },
        select: { id: true, version: true },
      });
      await this.audit.record(tx, [
        {
          actorId,
          action: 'listing.archive',
          entity: 'Listing',
          entityId: id,
          before: { status },
          after: { status: 'ARCHIVED' },
        },
      ]);
      if (mayHaveItem) await this.tellMarketplace(tx, id);
      return saved;
    });
  }

  /** Tells the marketplace once more what it has refused, or didn't answer to for 24 hours. */
  sync(id: string, actorId: string): Promise<SavedListing> {
    return this.db.runInTransaction(async (tx) => {
      await lockListings(tx, [id]);
      const listing = await tx.listing.findUnique({ where: { id } });
      if (!listing) throw listingNotFound();
      check(refusalToSync(listing));
      const { status, version, marketplaceError: error } = listing;
      await tx.listing.update({ where: { id }, data: UNSENT });
      await this.audit.record(tx, [
        {
          actorId,
          action: 'listing.sync',
          entity: 'Listing',
          entityId: id,
          before: { status, error },
          after: null,
        },
      ]);
      await this.tellMarketplace(tx, id);
      return { id, version };
    });
  }

  private tellMarketplace(tx: Tx, id: string): Promise<void> {
    return this.outbox.add(tx, [{ type: 'listing.publish_requested', entityId: id }]);
  }

  /** Locks the listing, after `lockPricing`, for a change by staff who saw this version of it. */
  private async lock(tx: Tx, id: string, version: number): Promise<Listing> {
    await lockListings(tx, [id]);
    const listing = await tx.listing.findUnique({ where: { id } });
    if (!listing) throw listingNotFound();
    if (listing.version !== version) {
      check({
        code: 'VERSION_CHANGED',
        message: 'Someone else has changed this listing meanwhile. Look at it again',
      });
    }
    return listing;
  }

  /**
   * Throws only if a product or the destination doesn't exist. `sold`: what the listing sells
   * already, if it is live.
   */
  private async examine(
    tx: Tx,
    channel: Channel,
    contents: ListingContents,
    listingId: string | null,
    sold: { productId: string }[] = [],
  ) {
    const setting = await readSetting(tx);
    const limits = (await readLimits(tx))[channel];
    const destination = await readDestinationCode(tx, contents.destinationId);
    if (!destination) {
      throw notFound({ code: 'DESTINATION_NOT_FOUND', message: 'No such destination' });
    }
    const productIds = contents.variations.map(({ productId }) => productId);
    const products = await readOffered(tx, channel, productIds, setting, listingId);
    if (products.size < productIds.length) {
      throw notFound({ code: 'PRODUCT_NOT_FOUND', message: 'One of the products does not exist' });
    }
    const violations: Violation[] = violationsOf(
      channel,
      limits,
      contents,
      destination,
      products,
      new Set(sold.map(({ productId }) => productId)),
    );
    const prices = productIds.map((id) => products.get(id)!.priceMyr);
    return { violations, prices, limits, products };
  }
}

/** Only there can what is live change. */
const isLiveOnWebsite = ({ channel, status }: Listing) => channel === 'WEBSITE' && status === 'LIVE';

/** All of them at once. */
function refuseViolations(violations: Violation[]): void {
  if (violations.length === 0) return;
  throw new ApiError(HttpStatus.CONFLICT, {
    code: 'LISTING_INVALID',
    message: 'This listing cannot be published as it is',
    details: violations,
  });
}

export const listingNotFound = () =>
  notFound({ code: 'LISTING_NOT_FOUND', message: 'No such listing' });

/** The marketplace has yet to take over a change. It gets 24 hours of its own. */
const UNSENT = {
  marketplaceStatus: 'PENDING',
  marketplaceError: null,
  marketplaceFailingSince: null,
} as const;

/** What is stored in the listing's own row. */
const columnsOf = ({ destinationId, productType, title, tier1Name, tier2Name }: ListingContents) => ({
  destinationId,
  productType,
  title,
  tier1Name,
  tier2Name,
});

/** For the audit log. */
const summaryOf = ({ variations, ...rest }: ListingContents) => ({
  ...rest,
  variationCount: variations.length,
});

/** The codes of the products that come and go. */
function difference(
  before: StoredContents,
  after: ListingContents,
  codeOf: (productId: string) => string,
) {
  const old = new Set(before.variations.map(({ productId }) => productId));
  const now = new Set(after.variations.map(({ productId }) => productId));
  return {
    added: [...now].filter((id) => !old.has(id)).map(codeOf),
    removed: before.variations
      .filter(({ productId }) => !now.has(productId))
      .map(({ productCode }) => productCode),
  };
}

@Module({
  imports: [ClockModule, AuditModule, OutboxModule],
  providers: [ListingService],
  exports: [ListingService],
})
export class ListingsModule {}
