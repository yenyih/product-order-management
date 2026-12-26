import { type Label, channelName, type Tone } from './codes.ts';
import type { Figures, ListingRow, ListingStatus, Violation } from './endpoints/listings.ts';
import type { Channel } from './endpoints/orders.ts';
import type { ProductType } from './endpoints/products.ts';
import { count } from './format.ts';

// The codes of listings in plain English, as lib/codes.ts has them for orders.

export const LISTING_STATUS: Record<ListingStatus, Label> = {
  DRAFT: ['Draft', 'neutral'],
  PUBLISHING: ['Being published', 'busy'],
  LIVE: ['Live', 'good'],
  ARCHIVED: ['Archived', 'neutral'],
};

export const PRODUCT_TYPES: Record<ProductType, string> = {
  DAILY_PACK: 'Day pass',
  DATA_PACK: 'Data plan',
};

/** How a listing stands at its marketplace. */
export interface MarketplaceState {
  label: Label;
  /** What to do, or what is waited for. */
  advice?: string;
  /** It doesn't settle by itself, or something may be sold that should not be. */
  needsStaff: boolean;
}

/** Undefined if there is nothing to say: on the website, and before it was ever sent. */
export function marketplaceState({
  channel,
  status,
  marketplace,
}: Pick<ListingRow, 'channel' | 'status' | 'marketplace'>): MarketplaceState | undefined {
  if (!marketplace) return undefined;
  const there = channelName(channel);
  const state = (text: string, tone: Tone, needsStaff: boolean, advice?: string) => ({
    label: [text, tone] as Label,
    needsStaff,
    advice,
  });
  switch (`${status} ${marketplace.status}` as const) {
    case 'ARCHIVED FAILED':
      return state(
        `May still be on sale at ${there}`,
        'bad',
        true,
        `We could not take it off sale. Look for it at ${there}, then tell ${there} again.`,
      );
    case 'ARCHIVED PENDING':
      return state(
        `May still be on sale at ${there}`,
        'warning',
        true,
        `We are taking it off sale, and keep trying for 24 hours. Until then buyers may still find it.`,
      );
    case 'ARCHIVED SYNCED':
      return state(`Off sale at ${there}`, 'neutral', false);
    case 'PUBLISHING FAILED':
      return state(
        `Not finished, and may be on sale at ${there}`,
        'bad',
        true,
        `Look for it at ${there} and settle what the message names, then try again. Or archive this listing, which takes it off sale there.`,
      );
    case 'PUBLISHING PENDING':
    case 'PUBLISHING SYNCED':
      return state(
        `Being created at ${there}`,
        'busy',
        false,
        `We wait for ${there} to take the listing. That is quick as a rule, and we keep trying for 24 hours. Its products are taken meanwhile.`,
      );
    case 'LIVE FAILED':
      return state(
        `${there} did not take the last change`,
        'bad',
        true,
        `Buyers may still see the title of before. Correct the title if the message is about it, or tell ${there} again.`,
      );
    case 'LIVE PENDING':
      return state(`${there} is being told of a change`, 'busy', false);
    case 'LIVE SYNCED':
      return state(`In sync with ${there}`, 'good', false);
    case 'DRAFT FAILED':
      return state(
        `${there} refused it`,
        'bad',
        true,
        'Change what the message names, then publish it again.',
      );
    // It is only sent once it is published.
    case 'DRAFT PENDING':
    case 'DRAFT SYNCED':
      return undefined;
  }
}

/** What buyers at the marketplace don't see yet. */
function priceBadges({
  channel,
  limitBreach,
  pushes,
}: Pick<ListingRow, 'channel' | 'limitBreach' | 'pushes'>): Label[] {
  if (!pushes) return [];
  const there = channelName(channel);
  const { refused, pending } = pushes;
  return [
    ...(refused > 0 ? [[`${there} did not take ${count(refused, 'price')}`, 'bad'] as Label] : []),
    // Over a limit they are held back instead, which has a text of its own.
    ...(pending > 0 && !limitBreach
      ? [[`${count(pending, 'price')} on ${pending === 1 ? 'its' : 'their'} way`, 'busy'] as Label]
      : []),
  ];
}

type AtMarketplace = Pick<
  ListingRow,
  'channel' | 'status' | 'marketplace' | 'limitBreach' | 'pushes'
>;

/** All of how it stands there. It is only in sync if buyers see all of our prices. */
export function marketplaceBadges(listing: AtMarketplace): Label[] {
  const state = marketplaceState(listing)?.label;
  const prices = priceBadges(listing);
  const isHidden = state?.[1] === 'good' && (listing.limitBreach || prices.length > 0);
  return [...(state && !isHidden ? [state] : []), ...prices];
}

/** Whether something at the marketplace settles by itself, so that it is worth another look. */
export const isMoving = ({ marketplace, limitBreach, pushes }: AtMarketplace): boolean =>
  marketplace?.status === 'PENDING' || (!limitBreach && pushes !== null && pushes.pending > 0);

/** Within a sentence. */
const nameOfPlace = (channel: Channel) =>
  channel === 'WEBSITE' ? 'the website' : channelName(channel);

/** Only prices that are sent to a marketplace can be held back. */
export const breachText = (channel: Channel) =>
  `Over a limit of ${nameOfPlace(channel)} since a new cost: ` +
  (channel === 'WEBSITE'
    ? 'buyers see its new prices at once all the same'
    : 'its new prices are held back');

/** What is in the way of publishing, and what to do about it. `nameOf`: what a product is called. */
export function violationText(
  { code, message, productCodes, listing }: Violation,
  { variationCount, limits, lowestMyr, highestMyr }: Figures,
  channel: Channel,
  nameOf: (productCode: string) => string,
): string {
  const there = nameOfPlace(channel);
  const names = listed(productCodes.map(nameOf));
  switch (code) {
    case 'EMPTY':
      return 'It has no products yet. Choose some in the grid.';
    case 'TOO_MANY_VARIATIONS': {
      const max = limits.maxVariations;
      if (max === null) break;
      const tooMany = variationCount - max;
      return `It has ${variationCount} variations, and ${there} allows ${max}. Take out ${tooMany} or more.`;
    }
    case 'PRICE_RATIO':
      if (limits.maxPriceRatio === null || lowestMyr === null || highestMyr === null) break;
      return (
        `The dearest product costs more than ${limits.maxPriceRatio} times the cheapest, which is ` +
        `the most that ${there} allows: ${names} (MYR ${lowestMyr} and MYR ${highestMyr}). ` +
        'Take out the cheapest or the dearest ones, and sell them in another listing.'
      );
    case 'PRODUCT_TAKEN': {
      if (!listing) break;
      const products = count(productCodes.length, 'product');
      const isOne = productCodes.length === 1;
      return (
        `${products} ${isOne ? 'is' : 'are'} sold in “${listing.title}” already: ${names}. ` +
        `Take ${isOne ? 'it' : 'them'} out here, or archive that listing first.`
      );
    }
    case 'PRODUCT_OFF_SALE':
      return `The provider no longer sells ${names}. Take ${productCodes.length === 1 ? 'it' : 'them'} out.`;
    case 'EQUAL_TIER_NAMES':
      return 'The two tiers need different names.';
    case 'SWAPPED_TIERS':
      return 'The names of the tiers are the wrong way round: the first is the data, and the second the days.';
  }
  // What the builder can't cause, and codes that are new.
  return /[.!?]$/.test(message) ? message : `${message}.`;
}

/** "A, B and C", and at most five by name. */
function listed(names: string[]): string {
  const shown = names.length > 6 ? [...names.slice(0, 5), `${names.length - 5} more`] : names;
  const last = shown.at(-1) ?? '';
  // The names have commas of their own.
  return shown.length < 2 ? last : `${shown.slice(0, -1).join('; ')} and ${last}`;
}
