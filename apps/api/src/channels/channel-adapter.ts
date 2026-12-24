import type { Channel, Decimal } from '@esim/domain';
import type { NormalisedOrder } from '../orders/order-intake.service.js';

export type Marketplace = Exclude<Channel, 'WEBSITE'>;
export const MARKETPLACES: Marketplace[] = ['SHOPEE', 'LAZADA'];

/**
 * Everything that knows how one marketplace works. Nothing outside sees its payloads. Make no
 * calls inside a database transaction. Methods that call the marketplace throw MarketplaceError.
 */
export interface ChannelAdapter {
  /** Checks the signature over the body exactly as it arrived. Header names are in lower case. */
  verifyPush(rawBody: Buffer, headers: Record<string, string>): boolean;
  /** Throws MalformedPushError. IGNORED is a push about something we don't handle. */
  parsePush(body: unknown): {
    dedupeKey: string;
    kind: 'ORDER' | 'REFUND' | 'IGNORED';
    externalId: string;
  };
  /** Throws NotFoundError if the marketplace has no such order. */
  fetchOrder(externalOrderId: string): Promise<NormalisedOrder>;
  /**
   * The orders created or changed from `from` to `to`, both included; at most 15 days. It waits for
   * `betweenPages` before each call after the first, and stops if that throws.
   */
  listOrdersSince(from: Date, to: Date, betweenPages?: BetweenPages): Promise<string[]>;
  fetchRefund(externalRefundId: string): Promise<NormalisedRefund>;
  /** As `listOrdersSince`. */
  listRefundsSince(from: Date, to: Date, betweenPages?: BetweenPages): Promise<string[]>;
  /**
   * The item that an earlier try to publish the listing has made, or null if there is none. Looks
   * for the known id as well as for our own references. Of several, the most complete.
   */
  findListing(listing: ListingRef): Promise<MarketplaceItem | null>;
  /**
   * Creates the item and puts it on sale, or finishes what `findListing` has found. The result has
   * the marketplace's own id for each of our SKUs. Waits for `betweenCalls` with the item's id
   * before each call after the one that created it, and stops if that throws. Throws
   * ListingRefusedError if the marketplace won't take the listing, however often it is sent.
   * Nothing is on sale then. After any other error, there may be an item. After an
   * ItemExistsError, there is one. An item that is found on sale keeps its title.
   */
  publishListing(
    listing: PublishInput,
    found?: MarketplaceItem | null,
    betweenCalls?: (externalItemId: string) => Promise<void>,
  ): Promise<PublishedItem>;
  /** Throws ListingRefusedError if the marketplace won't take the title. */
  changeTitle(externalItemId: string, title: string): Promise<void>;
  /**
   * Safe to repeat. A new item is needed to sell the same again. One that the marketplace says it
   * doesn't have, and that a lookup by this id doesn't find either, counts as off sale.
   */
  takeOffSale(externalItemId: string): Promise<void>;
  /**
   * One result per SKU, in the same order. Never throws for a price that wasn't taken: some of the
   * others may have been. It waits for `betweenCalls` before each call after the first, and stops if
   * that throws.
   */
  updatePrices(
    externalItemId: string,
    prices: PriceUpdate[],
    betweenCalls?: BetweenPages,
  ): Promise<PriceResult[]>;
  /** Tells the marketplace that the buyer has everything. Safe to repeat. */
  confirmFulfilment(externalOrderId: string): Promise<void>;
  /**
   * Sends the buyer of an order a chat message. Left out if the marketplace has no chat. Throws
   * MessageRefusedError if it won't pass the message on, however often it is sent.
   */
  messageBuyer?(message: BuyerMessage): Promise<void>;
  /**
   * Every entry of the order: one that is missing here is deleted, so it throws if it can't read them
   * all. The same one may come twice. `final`: the marketplace won't change the figures any more.
   */
  fetchSettlement(externalOrderId: string): Promise<{ final: boolean; entries: SettlementInput[] }>;
}

export type BetweenPages = () => Promise<void>;

export type PriceUpdate = { externalSkuId: string; priceMyr: string };

export type PriceResult = {
  externalSkuId: string;
  /**
   * REFUSED: sending the same price again gives the same answer. NO_ANSWER: an outage, a time-out, a
   * rate limit or a problem with our access. The price may have been taken all the same.
   */
  outcome: 'TAKEN' | 'REFUSED' | 'NO_ANSWER';
  /** Null if it was taken. */
  error: string | null;
};

export type BuyerMessage = { externalOrderId: string; buyerId: string; text: string };

export type NormalisedRefund = {
  externalRefundId: string;
  externalOrderId: string;
  status: 'REQUESTED' | 'REFUNDED' | 'REJECTED' | 'WITHDRAWN';
  lines: {
    /** As in the order. */
    externalLineId: string;
    quantity: number;
    /** For all of the line's units together. */
    amountMyr: Decimal;
  }[];
};

export type SettlementInput = {
  externalId: string;
  externalLineId: string | null;
  type: string;
  amountMyr: Decimal;
  occurredAt: Date;
};

/** What an item can be found by. */
export type ListingRef = {
  listingId: string;
  /** If we know it already. */
  externalItemId: string | null;
  skus: string[];
};

export type MarketplaceItem = {
  externalItemId: string;
  /** The marketplace's own id for each SKU that it has, also for those that aren't ours. */
  skus: Record<string, string>;
  /** BLOCKED: the marketplace keeps it off sale, and may let it back. */
  state: 'ON_SALE' | 'OFF_SALE' | 'BLOCKED';
  /** The other items of the same listing. There shouldn't be any. */
  duplicates: Pick<MarketplaceItem, 'externalItemId' | 'state'>[];
};

/** The first in `items`, which are in order, with the others as its duplicates. */
export function firstOf(items: Omit<MarketplaceItem, 'duplicates'>[]): MarketplaceItem | null {
  const [first, ...others] = items;
  if (!first) return null;
  const duplicates = others.map(({ externalItemId, state }) => ({ externalItemId, state }));
  return { ...first, duplicates };
}

/** For sorting: those with the most of `ours` first, then those on sale, then the known one. */
export const byCompleteness =
  (ours: string[], knownId: string | null) =>
  (a: Omit<MarketplaceItem, 'duplicates'>, b: Omit<MarketplaceItem, 'duplicates'>): number => {
    const rank = ({ externalItemId, skus, state }: typeof a) => [
      ours.filter((sku) => Object.hasOwn(skus, sku)).length,
      Number(state === 'ON_SALE'),
      Number(externalItemId === knownId),
    ];
    const [left, right] = [rank(a), rank(b)];
    const index = left.findIndex((value, position) => value !== right[position]);
    return index < 0 ? 0 : right[index]! - left[index]!;
  };

export type PublishedItem = {
  externalItemId: string;
  skus: Record<string, string>;
  /** False if it was there already: then nobody knows with which prices. */
  hasSentPrices: boolean;
};

export type PublishInput = {
  listingId: string;
  title: string;
  description: string;
  tier1Name: string;
  tier2Name: string;
  /** Those in use, in the order that buyers see. */
  options1: string[];
  options2: string[];
  variations: { sku: string; option1: string; option2: string; priceMyr: string }[];
};

/** A call that gave no usable answer. Its message holds no secrets. */
export class MarketplaceError extends Error {
  override name = 'MarketplaceError';

  constructor(
    readonly call: string,
    readonly reason: string,
    /** The marketplace's own error code, if it answered with one. */
    readonly code?: string,
    /** What it says in words, for staff. Not for logs. */
    readonly detail?: string,
  ) {
    super(`${call}: ${reason}`);
  }
}

export class NotFoundError extends MarketplaceError {
  override name = 'NotFoundError';
}

export class MessageRefusedError extends MarketplaceError {
  override name = 'MessageRefusedError';
}

/** The marketplace won't take a listing or a change to it. Sending it again doesn't help. */
export class ListingRefusedError extends MarketplaceError {
  override name = 'ListingRefusedError';
}

/** It won't create an item because our SKUs exist: there is one, whether a lookup shows it or not. */
export class ItemExistsError extends MarketplaceError {
  override name = 'ItemExistsError';
}

/** An order that must not be bought for. Asking again gives the same answer. */
export class WrongCurrencyError extends MarketplaceError {
  override name = 'WrongCurrencyError';
}

export class MalformedPushError extends Error {
  override name = 'MalformedPushError';
}

/** Throws unless there is an id for each variation. Without all of them, prices can't be sent. */
export function requireSkus(
  call: string,
  { variations }: PublishInput,
  skus: Record<string, string>,
): void {
  if (!hasAllSkus(variations, skus)) throw new MarketplaceError(call, 'a variation is missing');
}

export const hasAllSkus = (variations: { sku: string }[], skus: Record<string, string>) =>
  variations.every(({ sku }) => Object.hasOwn(skus, sku));
