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
  /** `skus` holds the marketplace's own id for each of our SKUs. */
  publishListing(listing: PublishInput): Promise<{ externalItemId: string; skus: Record<string, string> }>;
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

export type PublishInput = {
  title: string;
  description: string;
  tier1Name: string;
  tier2Name: string;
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

/** An order that must not be bought for. Asking again gives the same answer. */
export class WrongCurrencyError extends MarketplaceError {
  override name = 'WrongCurrencyError';
}

export class MalformedPushError extends Error {
  override name = 'MalformedPushError';
}
