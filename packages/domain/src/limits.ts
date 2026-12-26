import {
  type CatalogueProduct,
  type ListingDraft,
  type VariationDraft,
  dayText,
} from './grouping.js';
import { type Decimal, money, toText } from './money.js';

export type Channel = 'WEBSITE' | 'SHOPEE' | 'LAZADA';

export type ChannelLimits = {
  maxTiers: number;
  maxVariations: number | null;
  maxPriceRatio: Decimal | null;
};

export const DEFAULT_LIMITS: Record<Channel, ChannelLimits> = {
  SHOPEE: { maxTiers: 2, maxVariations: 50, maxPriceRatio: money('7') },
  LAZADA: { maxTiers: 2, maxVariations: 60, maxPriceRatio: null },
  WEBSITE: { maxTiers: 2, maxVariations: null, maxPriceRatio: null },
};

export type LimitViolation = {
  code:
    | 'EMPTY'
    | 'TOO_MANY_TIERS'
    | 'TOO_MANY_VARIATIONS'
    | 'PRICE_RATIO'
    | 'DUPLICATE_TIER_PAIR'
    | 'LABEL_MISMATCH';
  message: string;
  productCodes: string[];
};

/** Multiplied, not divided: exact at the boundary, and safe when the lowest price is zero. */
export const exceedsRatio = (lowest: Decimal, highest: Decimal, maxPriceRatio: Decimal): boolean =>
  highest.greaterThan(lowest.times(maxPriceRatio));

/** Every way `listing` breaks `limits` or disagrees with its products. Empty means valid. */
export function validateListing(
  limits: ChannelLimits,
  listing: ListingDraft,
  products: Map<string, CatalogueProduct>,
): LimitViolation[] {
  const { variations } = listing;
  const allCodes = variations.map((variation) => variation.productCode);
  const violations: LimitViolation[] = [];
  const add = (code: LimitViolation['code'], message: string, productCodes: string[]) =>
    violations.push({ code, message, productCodes });

  if (variations.length === 0) add('EMPTY', 'The listing has no variations', []);

  const tiers = [listing.tier1Name, listing.tier2Name].length;
  if (tiers > limits.maxTiers) {
    add('TOO_MANY_TIERS', `${tiers} tiers, the limit is ${limits.maxTiers}`, allCodes);
  }

  if (limits.maxVariations !== null && variations.length > limits.maxVariations) {
    const message = `${variations.length} variations, the limit is ${limits.maxVariations}`;
    add('TOO_MANY_VARIATIONS', message, allCodes);
  }

  const byPrice = [...variations].sort((a, b) => a.priceMyr.comparedTo(b.priceMyr));
  const lowest = byPrice[0];
  const highest = byPrice.at(-1);
  if (limits.maxPriceRatio && lowest && highest) {
    if (exceedsRatio(lowest.priceMyr, highest.priceMyr, limits.maxPriceRatio)) {
      add(
        'PRICE_RATIO',
        `Highest price ${toText(highest.priceMyr)} is more than ${limits.maxPriceRatio}× ` +
          `the lowest price ${toText(lowest.priceMyr)}`,
        [lowest.productCode, highest.productCode],
      );
    }
  }

  const pairs = new Map<string, VariationDraft[]>();
  for (const variation of variations) {
    const key = JSON.stringify([variation.option1, variation.option2]);
    pairs.set(key, [...(pairs.get(key) ?? []), variation]);
  }
  for (const [first, ...others] of pairs.values()) {
    if (first && others.length > 0) {
      add(
        'DUPLICATE_TIER_PAIR',
        `More than one variation is ${first.option1} × ${first.option2}`,
        [first, ...others].map((v) => v.productCode),
      );
    }
  }

  for (const variation of variations) {
    const problem = mismatch(listing, variation, products.get(variation.productCode));
    if (problem) {
      add('LABEL_MISMATCH', `${variation.productCode}: ${problem}`, [variation.productCode]);
    }
  }

  return violations;
}

function mismatch(
  listing: ListingDraft,
  variation: VariationDraft,
  product: CatalogueProduct | undefined,
): string | null {
  if (!product) return 'not in the catalogue';
  const checks: [string, string, string][] = [
    ['destination', listing.destination, product.destination],
    ['type', listing.type, product.type],
    ['data', variation.option1, product.dataLabel],
    ['days', variation.option2, dayText(product.usageDays)],
  ];
  const wrong = checks
    .filter(([, shown, actual]) => shown !== actual)
    .map(([name, shown, actual]) => `${name} is ${shown}, the product has ${actual}`);
  return wrong.length > 0 ? wrong.join('; ') : null;
}
