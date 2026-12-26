// What a listing may hold, and what staff may do with it.
import {
  type Channel,
  type ChannelLimits,
  type Decimal,
  dayText,
  type Destination,
  type LimitViolation,
  type ProductType,
  toText,
  validateListing,
} from '@esim/domain';
import type { ListingStatus, PushStatus } from '../generated/prisma/client.js';
import type { Refusal } from '../http/refusal.js';
import { dataLabelOf } from '../pricing/price-book.js';

/** What staff decide about a listing, apart from its channel. */
export interface ListingContents {
  destinationId: string;
  productType: ProductType;
  title: string;
  tier1Name: string;
  tier2Name: string;
  /** In the order that buyers see. */
  options1: string[];
  options2: string[];
  variations: { productId: string; option1: string; option2: string }[];
}

/** A product as it would be sold on one channel. */
export interface OfferedProduct {
  id: string;
  productCode: string;
  destination: Destination;
  type: ProductType;
  usageDays: number;
  dataGb: number | null;
  onSale: boolean;
  netPriceUsd: Decimal;
  priceMyr: Decimal;
  /** Another listing on this channel that sells it now. */
  takenBy: { id: string; title: string } | null;
}

export interface Violation extends Omit<LimitViolation, 'code'> {
  code:
    | LimitViolation['code']
    | 'PRODUCT_TAKEN'
    | 'PRODUCT_OFF_SALE'
    | 'WRONG_DESTINATION'
    | 'WRONG_TYPE'
    | 'SWAPPED_TIERS'
    | 'EQUAL_TIER_NAMES';
  /** For PRODUCT_TAKEN: the listing that has them. */
  listing?: { id: string; title: string };
}

/**
 * Everything that keeps the listing from being published. Empty means nothing does. `sold`: the
 * products that it sells already, which may go off sale without blocking other changes.
 */
export function violationsOf(
  channel: Channel,
  limits: ChannelLimits,
  contents: ListingContents,
  destination: Destination,
  products: Map<string, OfferedProduct>,
  sold: ReadonlySet<string>,
): Violation[] {
  const { productType: type, title, tier1Name, tier2Name } = contents;
  const offers = contents.variations.map((variation) => ({
    ...variation,
    product: products.get(variation.productId)!,
  }));
  const codesOf = (found: typeof offers) => found.map(({ product }) => product.productCode);
  const about = (
    code: Violation['code'],
    message: string,
    test: (offer: (typeof offers)[number]) => boolean,
  ): Violation[] => {
    const productCodes = codesOf(offers.filter(test));
    return productCodes.length > 0 ? [{ code, message, productCodes }] : [];
  };

  const isSwapped = ({ option1, option2, product }: (typeof offers)[number]) =>
    option1 === dayText(product.usageDays) && option2 === dataLabelOf(product.dataGb);
  const hasSwappedNames = /^days?$/i.test(tier1Name) && /^data$/i.test(tier2Name);
  const swapped = codesOf(offers.filter(isSwapped));
  const limitViolations = validateListing(
    limits,
    {
      channel,
      destination,
      type,
      title,
      tier1Name,
      tier2Name,
      variations: offers.map(({ product, option1, option2 }) => ({
        productCode: product.productCode,
        option1,
        option2,
        priceMyr: product.priceMyr,
      })),
    },
    // As if they fitted the listing, so that this finds wrong options only. The rest has codes of
    // its own below.
    new Map(
      offers.map(({ product: { productCode, usageDays, dataGb, netPriceUsd } }) => [
        productCode,
        { productCode, destination, type, usageDays, dataLabel: dataLabelOf(dataGb), netPriceUsd },
      ]),
    ),
  ).filter(
    ({ code, productCodes }) => code !== 'LABEL_MISMATCH' || !swapped.includes(productCodes[0]!),
  );

  const others = new Map(
    offers.flatMap(({ product: { takenBy } }) => (takenBy ? [[takenBy.id, takenBy]] : [])),
  );
  return [
    ...limitViolations,
    ...(swapped.length > 0 || hasSwappedNames
      ? [
          {
            code: 'SWAPPED_TIERS' as const,
            message: 'The first tier has to be the data, and the second the days',
            productCodes: swapped,
          },
        ]
      : []),
    ...(tier1Name.toLowerCase() === tier2Name.toLowerCase()
      ? [
          {
            code: 'EQUAL_TIER_NAMES' as const,
            message: 'The two tiers need different names',
            productCodes: [],
          },
        ]
      : []),
    ...about(
      'WRONG_DESTINATION',
      'These products are for another destination',
      ({ product }) => product.destination !== destination,
    ),
    ...about(
      'WRONG_TYPE',
      'These products are of the other type',
      ({ product }) => product.type !== type,
    ),
    ...about(
      'PRODUCT_OFF_SALE',
      'The provider no longer sells these products',
      ({ product }) => !product.onSale && !sold.has(product.id),
    ),
    ...[...others.values()].map((listing): Violation => {
      const productCodes = codesOf(offers.filter(({ product }) => product.takenBy?.id === listing.id));
      const count = productCodes.length;
      const message = `${count} of these products ${count === 1 ? 'is' : 'are'} live in "${listing.title}"`;
      return { code: 'PRODUCT_TAKEN', message, productCodes, listing };
    }),
  ];
}

/** What staff see of a listing's prices and its channel's limits. */
export function figuresOf(prices: Decimal[], limits: ChannelLimits) {
  const sorted = [...prices].sort((a, b) => a.comparedTo(b));
  const [lowest, highest] = [sorted[0], sorted.at(-1)];
  return {
    variationCount: prices.length,
    lowestMyr: lowest ? toText(lowest) : null,
    highestMyr: highest ? toText(highest) : null,
    /** Highest divided by lowest, with 2 decimals. */
    ratio: lowest && highest && !lowest.isZero() ? toText(highest.dividedBy(lowest)) : null,
    limits: shownLimits(limits),
  };
}

/** As text, like all that is compared with money. */
export const shownLimits = (limits: ChannelLimits) => ({
  ...limits,
  maxPriceRatio: limits.maxPriceRatio?.toFixed() ?? null,
});

export type ListingAction = 'EDIT' | 'EDIT_TITLE' | 'PUBLISH' | 'ARCHIVE' | 'SYNC';

/** What the rules below need to know. */
export interface ListingState {
  channel: Channel;
  status: ListingStatus;
  marketplaceStatus: PushStatus | null;
}

/** What staff can do with a listing now. */
export const actionsOf = (listing: ListingState): ListingAction[] => {
  const isTitleOnly = listing.status === 'LIVE' && listing.channel !== 'WEBSITE';
  const actions: [ListingAction, Refusal | null][] = [
    [isTitleOnly ? 'EDIT_TITLE' : 'EDIT', refusalToEdit(listing)],
    ['PUBLISH', refusalToPublish(listing)],
    ['ARCHIVE', refusalToArchive(listing)],
    ['SYNC', refusalToSync(listing)],
  ];
  return actions.flatMap(([action, refusal]) => (refusal ? [] : [action]));
};

const PUBLISHING: Refusal = {
  code: 'LISTING_IS_PUBLISHING',
  message: 'The marketplace is still creating this listing',
};
const ARCHIVED: Refusal = { code: 'LISTING_ARCHIVED', message: 'This listing was archived' };

export function refusalToEdit({ status }: ListingState): Refusal | null {
  if (status === 'PUBLISHING') return PUBLISHING;
  return status === 'ARCHIVED' ? ARCHIVED : null;
}

/** One that was given up while it was being published can be published again. */
export function refusalToPublish({ status, marketplaceStatus }: ListingState): Refusal | null {
  switch (status) {
    case 'DRAFT':
      return null;
    case 'PUBLISHING':
      return marketplaceStatus === 'FAILED' ? null : PUBLISHING;
    case 'LIVE':
      return { code: 'LISTING_IS_LIVE', message: 'This listing is live already' };
    case 'ARCHIVED':
      return ARCHIVED;
  }
}

export const refusalToArchive = ({ status }: ListingState): Refusal | null =>
  status === 'ARCHIVED' ? ARCHIVED : null;

/** A draft that was refused has to be published again instead. */
export const refusalToSync = ({ status, marketplaceStatus }: ListingState): Refusal | null =>
  marketplaceStatus === 'FAILED' && status !== 'DRAFT'
    ? null
    : { code: 'NOTHING_FAILED', message: 'Nothing about this listing has failed' };

/** Where moving a product is a matter of a new listing, as a marketplace's SKUs can't be moved. */
export function refusalToChangeLive(
  channel: Channel,
  before: ListingContents,
  after: ListingContents,
): Refusal | null {
  const isSame = (names: (keyof ListingContents)[]) =>
    names.every((name) => JSON.stringify(before[name]) === JSON.stringify(after[name]));
  if (channel === 'WEBSITE') {
    return isSame(['destinationId', 'productType'])
      ? null
      : {
          code: 'LISTING_IS_LIVE',
          message:
            'The destination and type of a live listing cannot change. Publish a new listing, and ' +
            'archive this one',
        };
  }
  const isUnchanged =
    isSame(['destinationId', 'productType', 'tier1Name', 'tier2Name', 'options1', 'options2']) &&
    pairsOf(before) === pairsOf(after);
  return isUnchanged
    ? null
    : {
        code: 'LISTING_IS_LIVE',
        message:
          'Only the title of a listing that is live on a marketplace can change. Publish a new ' +
          'listing, and archive this one',
      };
}

const pairsOf = ({ variations }: ListingContents) =>
  variations
    .map(({ productId, option1, option2 }) => JSON.stringify([productId, option1, option2]))
    .sort()
    .join();
