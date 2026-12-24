import type { Channel } from '@esim/domain';
import { HttpStatus, Injectable, Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AuditService } from '../audit/audit.service.js';
import { lockListings } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import type { Listing, ListingStatus } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import { check, notFound } from '../http/refusal.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { lockPricing, readLimits, readSetting } from '../pricing/price-book.js';
import {
  figuresOf,
  type ListingContents,
  refusalToEdit,
  refusalToPublish,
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

/** What staff do with listings. Everything that changes one takes `lockPricing` before its row. */
@Injectable()
export class ListingService {
  constructor(
    private readonly db: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  /** What stands in the way of publishing `contents`, with the figures. Saves nothing. */
  async validate(channel: Channel, contents: ListingContents, listingId: string | null = null) {
    const { violations, prices, limits } = await this.examine(
      this.db,
      channel,
      contents,
      listingId,
    );
    const optionCounts = [contents.options1.length, contents.options2.length];
    return { violations, optionCounts, ...figuresOf(prices, limits) };
  }

  /** A draft may be empty or break limits. Those count once it is published. */
  create(channel: Channel, contents: ListingContents, actorId: string): Promise<SavedListing> {
    return this.db.runInTransaction(async (tx) => {
      await lockPricing(tx);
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

  /** Replaces all of a listing's contents. `version` is the one that staff saw. */
  save(
    id: string,
    version: number,
    contents: ListingContents,
    actorId: string,
  ): Promise<SavedListing> {
    return this.db.runInTransaction(async (tx) => {
      const listing = await this.lock(tx, id, version);
      check(refusalToEdit(listing));
      const { products } = await this.examine(tx, listing.channel, contents, id);
      const before = await readContents(tx, id);
      await writeContents(tx, { id, channel: listing.channel, isOnSale: false }, contents);
      const saved = await tx.listing.update({
        where: { id },
        data: { ...columnsOf(contents), version: { increment: 1 } },
        select: { id: true, version: true },
      });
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
    return this.db.runInTransaction(async (tx) => {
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
          marketplaceStatus: isWebsite ? null : 'PENDING',
          marketplaceError: null,
          marketplaceFailingSince: null,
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

  private tellMarketplace(tx: Tx, id: string): Promise<void> {
    return this.outbox.add(tx, [{ type: 'listing.publish_requested', entityId: id }]);
  }

  /** Locks the listing for a change by staff who saw this version of it. */
  private async lock(tx: Tx, id: string, version: number): Promise<Listing> {
    await lockPricing(tx);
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

  /** Throws only if a product or the destination doesn't exist. */
  private async examine(
    tx: Tx,
    channel: Channel,
    contents: ListingContents,
    listingId: string | null,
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
    const violations: Violation[] = violationsOf(channel, limits, contents, destination, products);
    const prices = productIds.map((id) => products.get(id)!.priceMyr);
    return { violations, prices, limits, products };
  }
}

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
  imports: [AuditModule, OutboxModule],
  providers: [ListingService],
  exports: [ListingService],
})
export class ListingsModule {}
