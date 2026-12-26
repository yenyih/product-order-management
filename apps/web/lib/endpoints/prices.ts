import { apiFetch, apiPost, apiPut, type Page, withQuery } from '../api.ts';
import type { ListingStatus, PushStatus } from './listings.ts';
import type { Channel } from './orders.ts';
import type { ProductType } from './products.ts';

/** What a product sells at on one channel. */
export interface PriceRow {
  /** The same as `productId`, for tables. */
  id: string;
  productId: string;
  productCode: string;
  name: string;
  destination: { id: string; name: string };
  type: ProductType;
  usageDays: number;
  dataGb: number | null;
  onSale: boolean;
  defaultMyr: string;
  overrideMyr: string | null;
  /** The override if there is one, and else the default. */
  priceMyr: string;
  isBelowCost: boolean;
  /** The one that sells it there, or is being published with it. */
  listing: { id: string; title: string; status: ListingStatus; limitBreach: boolean } | null;
  /** Null if there is no marketplace to send the price to. */
  push: { status: PushStatus; lastAcceptedMyr: string | null; error: string | null } | null;
  /** These only with profit.view. */
  costUsd?: string;
  /** Before the channel's fee. */
  marginMyr?: string;
  marginPct?: string | null;
  /** When this page asked for it, to tell which of two answers about a product is the newer one. */
  readAt: number;
}

export interface PriceFilters {
  channel: Channel;
  destination?: string;
  /** A part of the product's code or name. */
  search?: string;
  pushStatus?: string;
  overridden?: string;
  belowCost?: string;
  breach?: string;
  cursor?: string;
}

const PRICES = '/admin/prices';

/** Whether it is what some page of the prices reads. */
export const isPricesPath = (path: unknown) =>
  typeof path === 'string' && path.startsWith(`${PRICES}?`);

export const pricesPath = (filters: PriceFilters) => withQuery(PRICES, { ...filters });

export async function readPrices(path: string): Promise<Page<PriceRow>> {
  const readAt = Date.now();
  const { items, nextCursor } = await apiFetch<Page<Omit<PriceRow, 'id' | 'readAt'>>>(path);
  return { items: items.map((row) => ({ ...row, id: row.productId, readAt })), nextCursor };
}

/** Null removes the override. */
export interface PriceChange {
  productId: string;
  overrideMyr: string | null;
}

/** A price under what the eSIM costs us, as errors and previews name it. */
export interface Loss {
  channel: Channel;
  productCode: string;
  priceMyr: string;
  /** Only for those who may see costs. */
  costMyr?: string;
}

/** All of `changes` or none. `changed` are those that differ from before. */
export const setPrices = (channel: Channel, changes: PriceChange[], confirmBelowCost: boolean) =>
  apiPut<{ changed: number }>(PRICES, { channel, changes, confirmBelowCost });

/** Sends every price of the listing again that its marketplace did not take. */
export const sendPricesAgain = (listingId: string) =>
  apiPost<{ queued: number }>(`${PRICES}/push`, { listingId });

/** The page of prices with those that the marketplace did not take, of one destination. */
export const refusedPricesOf = (channel: Channel, destination?: string) =>
  withQuery('/prices', { view: channel, destination, pushStatus: 'FAILED' });
