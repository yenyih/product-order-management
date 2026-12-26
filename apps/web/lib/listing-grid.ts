import {
  type CatalogueProduct,
  type ChannelLimits,
  compareDataLabels,
  compareDayLabels,
  exceedsRatio,
  money,
  toText,
  validateListing,
} from '@esim/domain';
import type { Check, Contents, Figures, Limits, Listing, Violation } from './endpoints/listings.ts';
import type { Channel } from './endpoints/orders.ts';
import type { OfferedProduct, ProductType } from './endpoints/products.ts';

// What the listing builder knows, apart from how it looks. The rules and the order of the options
// are those of @esim/domain, which the API uses too. The API still decides.

/** 1 is the data, which makes the rows, and 2 the days, which make the columns. */
export type Tier = 1 | 2;

/** What someone has put together so far. */
export interface Draft {
  title: string;
  tier1Name: string;
  tier2Name: string;
  /** In order. One can be there without a product. */
  options1: string[];
  options2: string[];
  /** Ids of products. */
  chosen: ReadonlySet<string>;
}

/** A product that a listing could sell. */
export interface Offer {
  id: string;
  productCode: string;
  option1: string;
  option2: string;
  usageDays: number;
  priceMyr: string;
  onSale: boolean;
  /** Another listing on this channel that sells it now. */
  takenBy: { id: string; title: string } | null;
  /** The provider sells it, or the listing does already. */
  canSell: boolean;
  canChoose: boolean;
}

/** Every product of one destination and type, as one channel sells it. */
export interface Shelf {
  byId: ReadonlyMap<string, Offer>;
  at: (option1: string, option2: string) => readonly Offer[];
}

/** One place of the grid. */
export interface Cell {
  offer: Offer | null;
  isChosen: boolean;
}

const pairOf = (option1: string, option2: string) => JSON.stringify([option1, option2]);

/**
 * `listingId`: the listing that is edited, whose own products are free for it. `sold`: what it sells
 * already, if it is live, which may stay although the provider no longer sells it.
 */
export function shelfOf(
  products: readonly OfferedProduct[],
  listingId: string | null,
  sold: ReadonlySet<string>,
): Shelf {
  const byId = new Map<string, Offer>();
  const byPair = new Map<string, Offer[]>();
  for (const { id, productCode, option1, option2, usageDays, priceMyr, onSale, listing } of products) {
    const takenBy = listing && listing.id !== listingId ? listing : null;
    const canSell = onSale || sold.has(id);
    const canChoose = takenBy === null && canSell;
    const offer = {
      id,
      productCode,
      option1,
      option2,
      usageDays,
      priceMyr,
      onSale,
      takenBy,
      canSell,
      canChoose,
    };
    byId.set(id, offer);
    const pair = pairOf(option1, option2);
    byPair.set(pair, [...(byPair.get(pair) ?? []), offer]);
  }
  return { byId, at: (option1, option2) => byPair.get(pairOf(option1, option2)) ?? [] };
}

export const EMPTY_DRAFT: Draft = {
  title: '',
  tier1Name: 'Data',
  tier2Name: 'Days',
  options1: [],
  options2: [],
  chosen: new Set(),
};

const inOrder = (tier: Tier, labels: Iterable<string>): string[] =>
  [...new Set(labels)].sort(tier === 1 ? compareDataLabels : compareDayLabels);

/** What is stored, for editing it. The options are those that its products have. */
export function draftOf(listing: Listing, shelf: Shelf): Draft {
  const { title, tier1Name, tier2Name, options1, options2, variations } = listing;
  const offers = variations.flatMap(({ product }) => shelf.byId.get(product.id) ?? []);
  return {
    title,
    tier1Name,
    tier2Name,
    options1: inOrder(1, [...options1, ...offers.map((offer) => offer.option1)]),
    options2: inOrder(2, [...options2, ...offers.map((offer) => offer.option2)]),
    chosen: new Set(offers.map(({ id }) => id)),
  };
}

/** The products of the listing that are not for its destination and type, so not in the grid. */
export const strangersOf = (listing: Listing, shelf: Shelf): string[] =>
  listing.variations.flatMap(({ product }) => (shelf.byId.has(product.id) ? [] : product.name));

const optionsOf = (draft: Draft, tier: Tier) => (tier === 1 ? draft.options1 : draft.options2);

const chosenOffers = (draft: Draft, shelf: Shelf): Offer[] =>
  [...draft.chosen].flatMap((id) => shelf.byId.get(id) ?? []);

/** If several products fit the place: the chosen one, or else the first that can be chosen. */
export function cellAt(draft: Draft, shelf: Shelf, option1: string, option2: string): Cell {
  const offers = shelf.at(option1, option2);
  const chosen = offers.find(({ id }) => draft.chosen.has(id));
  const offer = chosen ?? offers.find(({ canChoose }) => canChoose) ?? offers[0] ?? null;
  return { offer, isChosen: chosen !== undefined };
}

/** The places of a row or column. */
const lineOf = (draft: Draft, shelf: Shelf, tier: Tier, label: string): Cell[] =>
  optionsOf(draft, tier === 1 ? 2 : 1).map((other) =>
    tier === 1 ? cellAt(draft, shelf, label, other) : cellAt(draft, shelf, other, label),
  );

const withOptions = (draft: Draft, tier: Tier, labels: string[]): Draft =>
  tier === 1 ? { ...draft, options1: labels } : { ...draft, options2: labels };

/** Adds rows or columns, with every product in them that can be chosen. */
export function addOptions(draft: Draft, shelf: Shelf, tier: Tier, labels: string[]): Draft {
  const next = withOptions(draft, tier, inOrder(tier, [...optionsOf(draft, tier), ...labels]));
  const added = labels
    .flatMap((label) => lineOf(next, shelf, tier, label))
    .flatMap(({ offer, isChosen }) => (offer?.canChoose && !isChosen ? [offer.id] : []));
  return { ...next, chosen: new Set([...draft.chosen, ...added]) };
}

/** Takes out a row or column with its products. */
export function removeOption(draft: Draft, shelf: Shelf, tier: Tier, label: string): Draft {
  const isInLine = ({ option1, option2 }: Offer) => (tier === 1 ? option1 : option2) === label;
  const kept = chosenOffers(draft, shelf).filter((offer) => !isInLine(offer));
  return {
    ...withOptions(draft, tier, optionsOf(draft, tier).filter((each) => each !== label)),
    chosen: new Set(kept.map(({ id }) => id)),
  };
}

/** One that can't be chosen can still be taken out. */
export function toggleCell(draft: Draft, { offer, isChosen }: Cell): Draft {
  if (!offer || (!isChosen && !offer.canChoose)) return draft;
  const chosen = new Set(draft.chosen);
  if (isChosen) chosen.delete(offer.id);
  else chosen.add(offer.id);
  return { ...draft, chosen };
}

/** Chooses all of a row or column that can be chosen, or if they are already, none of it. */
export function toggleLine(draft: Draft, shelf: Shelf, tier: Tier, label: string): Draft {
  const cells = lineOf(draft, shelf, tier, label);
  const missing = cells.filter(({ offer, isChosen }) => !isChosen && offer?.canChoose);
  const changing = missing.length > 0 ? missing : cells.filter(({ isChosen }) => isChosen);
  return changing.reduce(toggleCell, draft);
}

/** The options that aren't in the grid yet, and how many of their products can be chosen. */
export function optionsToAdd(
  draft: Draft,
  shelf: Shelf,
  tier: Tier,
): { label: string; free: number }[] {
  const free = new Map<string, number>();
  for (const offer of shelf.byId.values()) {
    const label = tier === 1 ? offer.option1 : offer.option2;
    free.set(label, (free.get(label) ?? 0) + (offer.canChoose ? 1 : 0));
  }
  const shown = new Set(optionsOf(draft, tier));
  return inOrder(tier, free.keys())
    .filter((label) => !shown.has(label))
    .map((label) => ({ label, free: free.get(label)! }));
}

/** The other listings that have products of this grid, in the order in which they are met. */
export function takersIn(draft: Draft, shelf: Shelf): { id: string; title: string }[] {
  const takers = draft.options1
    .flatMap((label) => lineOf(draft, shelf, 1, label))
    .flatMap(({ offer }) => (offer?.takenBy ? [offer.takenBy] : []));
  return [...new Map(takers.map((listing) => [listing.id, listing])).values()];
}

// ---------------------------------------------------------------- What is sent

export function contentsOf(
  draft: Draft,
  shelf: Shelf,
  about: { destination: string; productType: ProductType },
): Contents {
  const { title, tier1Name, tier2Name, options1, options2 } = draft;
  return {
    ...about,
    title: title.trim(),
    tier1Name: tier1Name.trim(),
    tier2Name: tier2Name.trim(),
    options1,
    options2,
    variations: chosenOffers(draft, shelf).map(({ id, option1, option2 }) => ({
      productId: id,
      option1,
      option2,
    })),
  };
}

/** What the API has, as it takes it. */
export const storedContents = (listing: Listing): Contents => ({
  destination: listing.destination.id,
  productType: listing.productType,
  title: listing.title,
  tier1Name: listing.tier1Name,
  tier2Name: listing.tier2Name,
  options1: listing.options1,
  options2: listing.options2,
  variations: listing.variations.map(({ product, option1, option2 }) => ({
    productId: product.id,
    option1,
    option2,
  })),
});

/** The same text for the same contents, whatever order things were chosen in. */
export const keyOf = ({ options1, options2, variations, ...rest }: Contents): string =>
  JSON.stringify([
    ...[rest.destination, rest.productType, rest.title, rest.tier1Name, rest.tier2Name],
    inOrder(1, options1),
    inOrder(2, options2),
    variations.map((each) => JSON.stringify([each.productId, each.option1, each.option2])).sort(),
  ]);

// ---------------------------------------------------------------- The meters

const limitsOf = ({ maxPriceRatio, ...rest }: Limits): ChannelLimits => ({
  ...rest,
  maxPriceRatio: maxPriceRatio === null ? null : money(maxPriceRatio),
});

/** The products that can't be published, in the order and with the codes of the API. */
function refusedIn(offers: Offer[]): Violation[] {
  const codesOf = (found: Offer[]) => found.map(({ productCode }) => productCode);
  const offSale = codesOf(offers.filter(({ canSell }) => !canSell));
  const takers = new Map(offers.flatMap(({ takenBy }) => (takenBy ? [[takenBy.id, takenBy]] : [])));
  return [
    ...(offSale.length > 0
      ? [{ code: 'PRODUCT_OFF_SALE' as const, message: 'Off sale', productCodes: offSale }]
      : []),
    ...[...takers.values()].map(({ id, title }) => ({
      code: 'PRODUCT_TAKEN' as const,
      message: 'Taken',
      productCodes: codesOf(offers.filter(({ takenBy }) => takenBy?.id === id)),
      listing: { id, title },
    })),
  ];
}

/**
 * What can be told without asking the API: the limits, by the rule that it uses itself, and which
 * products are taken or off sale, as of when they were read.
 */
export function checkHere(
  channel: Channel,
  contents: Contents,
  shelf: Shelf,
  limits: Limits,
): Check {
  const { productType: type, title, tier1Name, tier2Name } = contents;
  // Every product on the shelf is for this destination, so which one it is makes no difference.
  const destination = 'CN';
  const offers = contents.variations.map((variation) => ({
    ...variation,
    offer: shelf.byId.get(variation.productId)!,
  }));
  const products = new Map<string, CatalogueProduct>(
    offers.map(({ offer: { productCode, usageDays, option1 } }) => [
      productCode,
      // The rule doesn't look at the cost, which not everyone may see.
      { productCode, destination, type, usageDays, dataLabel: option1, netPriceUsd: money('0') },
    ]),
  );
  const variations = offers.map(({ option1, option2, offer }) => ({
    productCode: offer.productCode,
    option1,
    option2,
    priceMyr: money(offer.priceMyr),
  }));
  const violations = validateListing(
    limitsOf(limits),
    { channel, destination, type, title, tier1Name, tier2Name, variations },
    products,
  );
  const prices = variations.map(({ priceMyr }) => priceMyr).sort((a, b) => a.comparedTo(b));
  const [lowest, highest] = [prices[0], prices.at(-1)];
  return {
    violations: [...violations, ...refusedIn(offers.map(({ offer }) => offer))],
    variationCount: variations.length,
    lowestMyr: lowest ? toText(lowest) : null,
    highestMyr: highest ? toText(highest) : null,
    ratio: lowest && highest && !lowest.isZero() ? toText(highest.dividedBy(lowest)) : null,
    limits,
  };
}

/** Whether the API sees other prices than the grid shows, or other products that are taken. */
export function isOutdated(shelf: Shelf, here: Check, answer: Check): boolean {
  const refusedBy = ({ violations }: Check) =>
    violations.flatMap(({ code, productCodes }) =>
      code === 'PRODUCT_TAKEN' || code === 'PRODUCT_OFF_SALE' ? productCodes : [],
    );
  const refused = new Set(refusedBy(answer));
  return (
    here.lowestMyr !== answer.lowestMyr ||
    here.highestMyr !== answer.highestMyr ||
    refusedBy(here).some((code) => !refused.has(code)) ||
    [...shelf.byId.values()].some((offer) => offer.canChoose && refused.has(offer.productCode))
  );
}

/** A meter in words, and how full it is. `percent` is null without a limit. */
export interface Reading {
  text: string;
  percent: string | null;
  isOver: boolean;
}

export function variationsReading({ variationCount, limits: { maxVariations } }: Figures): Reading {
  if (maxVariations === null) {
    return { text: `${variationCount}, without a limit`, percent: null, isOver: false };
  }
  return {
    text: `${variationCount} of ${maxVariations}`,
    percent: percentOf(String(variationCount), String(maxVariations)),
    isOver: variationCount > maxVariations,
  };
}

export function ratioReading({ lowestMyr, highestMyr, ratio, limits }: Figures): Reading {
  const { maxPriceRatio: max } = limits;
  if (lowestMyr === null || highestMyr === null) {
    return {
      text: max === null ? 'No products yet, without a limit' : `No products yet, at most ${max}×`,
      percent: max && '0',
      isOver: false,
    };
  }
  if (max === null) {
    return { text: `${ratio ?? '–'}×, without a limit`, percent: null, isOver: false };
  }
  const isOver = exceedsRatio(money(lowestMyr), money(highestMyr), money(max));
  // Two decimals can hide by how little it is over.
  const isJustOver = isOver && ratio !== null && !money(ratio).greaterThan(money(max));
  const text = isJustOver ? `just over ${max}×` : `${ratio ?? '–'}× of ${max}×`;
  return { text, percent: isOver ? '100' : percentOf(ratio ?? '0', max), isOver };
}

export const tiersReading = ({ limits: { maxTiers } }: Figures): Reading => ({
  text: `2 of ${maxTiers}`,
  percent: percentOf('2', String(maxTiers)),
  isOver: maxTiers < 2,
});

function percentOf(value: string, max: string): string {
  const percent = money(value).dividedBy(money(max)).times(100);
  return percent.greaterThan(100) ? '100' : percent.toFixed(1);
}

/** What sells at `priceMyr`, by its options, such as "1GB, 4 Days". */
export const nameAt = (contents: Contents, shelf: Shelf, priceMyr: string | null) => {
  const found = contents.variations.find(
    ({ productId }) => shelf.byId.get(productId)?.priceMyr === priceMyr,
  );
  return found && `${found.option1}, ${found.option2}`;
};

// ---------------------------------------------------------------- The keyboard

/** Where the focus is. Row or column -1 are the names. */
export interface Position {
  row: number;
  column: number;
}

/** Where a key leads to in a grid of that size. Undefined if it is none of its keys. */
export function move(
  { row, column }: Position,
  { key, ctrlKey }: { key: string; ctrlKey: boolean },
  rows: number,
  columns: number,
): Position | undefined {
  const steps: Record<string, Position> = {
    ArrowUp: { row: row - 1, column },
    ArrowDown: { row: row + 1, column },
    ArrowLeft: { row, column: column - 1 },
    ArrowRight: { row, column: column + 1 },
    Home: { row: ctrlKey ? 0 : row, column: 0 },
    End: { row: ctrlKey ? rows - 1 : row, column: columns - 1 },
  };
  return Object.hasOwn(steps, key) ? inside(steps[key]!, rows, columns) : undefined;
}

/** The nearest place that there is. The corner between the names is none. */
export function inside({ row, column }: Position, rows: number, columns: number): Position {
  const place = {
    row: Math.max(-1, Math.min(row, rows - 1)),
    column: Math.max(-1, Math.min(column, columns - 1)),
  };
  if (place.row !== -1 || place.column !== -1) return place;
  return columns > 0 ? { row: -1, column: 0 } : { row: 0, column: -1 };
}
