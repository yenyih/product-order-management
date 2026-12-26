import { apiPost, apiPut, withQuery } from '../api.ts';
import type { Channel } from './orders.ts';
import type { ProductType } from './products.ts';

export type ListingStatus = 'DRAFT' | 'PUBLISHING' | 'LIVE' | 'ARCHIVED';
/** `EDIT` is everything, `EDIT_TITLE` only the title. */
export type ListingAction = 'EDIT' | 'EDIT_TITLE' | 'PUBLISH' | 'ARCHIVE' | 'SYNC';
export type PushStatus = 'PENDING' | 'SYNCED' | 'FAILED';

export type ViolationCode =
  | 'EMPTY'
  | 'TOO_MANY_TIERS'
  | 'TOO_MANY_VARIATIONS'
  | 'PRICE_RATIO'
  | 'DUPLICATE_TIER_PAIR'
  | 'LABEL_MISMATCH'
  | 'PRODUCT_TAKEN'
  | 'PRODUCT_OFF_SALE'
  | 'WRONG_DESTINATION'
  | 'WRONG_TYPE'
  | 'SWAPPED_TIERS'
  | 'EQUAL_TIER_NAMES';

/** Something that keeps a listing from being published. */
export interface Violation {
  code: ViolationCode;
  message: string;
  productCodes: string[];
  /** For PRODUCT_TAKEN: the listing that has them. */
  listing?: { id: string; title: string };
}

/** What a channel allows. Null means no limit. */
export interface Limits {
  maxTiers: number;
  maxVariations: number | null;
  maxPriceRatio: string | null;
}

export interface Figures {
  variationCount: number;
  /** Null without products. */
  lowestMyr: string | null;
  highestMyr: string | null;
  /** Highest divided by lowest, with 2 decimals. */
  ratio: string | null;
  limits: Limits;
}

export interface Destination {
  id: string;
  name: string;
}

export interface ListingRow extends Figures {
  id: string;
  channel: Channel;
  destination: Destination;
  productType: ProductType;
  title: string;
  status: ListingStatus;
  version: number;
  /** A new cost took it over a limit of its channel, and its prices are held back. */
  limitBreach: boolean;
  /** Null for the website, and before it is published for the first time. */
  marketplace: { status: PushStatus; error: string | null; itemId: string | null } | null;
  /**
   * How many prices the marketplace refused, and how many it has yet to take. Those are held back
   * with `limitBreach`. Null unless it is live on a marketplace.
   */
  pushes: { refused: number; pending: number } | null;
  actions: ListingAction[];
  createdAt: string;
  updatedAt: string;
}

export interface Variation {
  id: string;
  sku: string;
  option1: string;
  option2: string;
  product: { id: string; productCode: string; name: string; onSale: boolean };
  priceMyr: string;
  /** How the marketplace took the price. Null if there is none to send it to. */
  push: { status: PushStatus; lastAcceptedMyr: string | null; error: string | null } | null;
}

export interface Listing extends ListingRow {
  description: string;
  tier1Name: string;
  tier2Name: string;
  options1: string[];
  options2: string[];
  variations: Variation[];
}

/** What staff decide about a listing, apart from its channel. Always sent whole. */
export interface Contents {
  destination: string;
  productType: ProductType;
  title: string;
  tier1Name: string;
  tier2Name: string;
  options1: string[];
  options2: string[];
  variations: { productId: string; option1: string; option2: string }[];
}

/** What stands in the way of publishing, with the figures. */
export interface Check extends Figures {
  violations: Violation[];
}

export interface ListingFilters {
  channel?: string;
  destination?: string;
  productType?: string;
  status?: string;
  /** A part of the title. */
  search?: string;
  breach?: string;
  /** How it stands at its marketplace. */
  marketplace?: string;
  cursor?: string;
}

const LISTINGS = '/admin/listings';

export const listingsPath = (filters: ListingFilters) => withQuery(LISTINGS, { ...filters });
export const listingPath = (id: string) => `${LISTINGS}/${id}`;

/** What a listing can be made for, and what each channel allows. */
export interface Choices {
  destinations: Destination[];
  limits: Record<Channel, Limits>;
}
export const CHOICES = `${LISTINGS}/choices`;

interface Saved {
  id: string;
  version: number;
}

export const createListing = (channel: Channel, contents: Contents) =>
  apiPost<Saved>(LISTINGS, { channel, ...contents });
/** `listingId`: the one that is edited, whose own products aren't taken. */
export const checkListing = (body: Contents & { channel: Channel; listingId?: string }) =>
  apiPost<Check>(`${LISTINGS}/validate`, body);

/** What staff can do with a listing. `version` is the one they saw. */
export const listingCalls = (id: string) => ({
  save: (version: number, contents: Contents) =>
    apiPut<Saved>(listingPath(id), { version, ...contents }),
  publish: (version: number) =>
    apiPost<Saved & { status: ListingStatus }>(`${listingPath(id)}/publish`, { version }),
  archive: (version: number) => apiPost<Saved>(`${listingPath(id)}/archive`, { version }),
  sync: () => apiPost<Saved>(`${listingPath(id)}/sync`),
});
