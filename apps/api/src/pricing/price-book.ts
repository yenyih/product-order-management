// What decides about the prices of listings, read at one moment, and the rules over it.
import {
  type CatalogueProduct,
  type Channel,
  type ChannelLimits,
  type Decimal,
  defaultPrice,
  type Destination,
  effectivePrice,
  type LimitViolation,
  money,
  type PricingRule,
  type ProductType,
  toText,
  validateListing,
  type VariationDraft,
} from '@esim/domain';
import type { Tx } from '../db/transaction.js';
import type { ListingStatus, PushStatus } from '../generated/prisma/client.js';

/** The listings whose prices have to keep to the limits. Drafts are checked when published. */
export const LISTED = ['PUBLISHING', 'LIVE'] satisfies ListingStatus[];

/** A row of PricingSetting. */
export interface Setting {
  id: string;
  markup: Decimal;
  usdMyrRate: Decimal;
}

export interface PricedVariation {
  id: string;
  sku: string;
  externalSkuId: string | null;
  pushStatus: PushStatus;
  lastPushedPriceMyr: Decimal | null;
  productId: string;
  product: CatalogueProduct;
  option1: string;
  option2: string;
  overrideMyr: Decimal | null;
}

/** A listing with its active variations. */
export interface PricedListing {
  id: string;
  channel: Channel;
  title: string;
  status: ListingStatus;
  limitBreach: boolean;
  externalItemId: string | null;
  destination: Destination;
  productType: ProductType;
  variations: PricedVariation[];
}

export interface PriceBook {
  setting: Setting;
  limits: Record<Channel, ChannelLimits>;
  listings: PricedListing[];
}

/**
 * Everything that changes prices, or which prices belong together, takes this first and then locks
 * the listings by id. So no two changes that each keep to a limit can break it together, also for
 * products without a listing yet.
 */
export async function lockPricing(tx: Tx): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('pricing'))`;
}

/** Locks those of all channels, or of one, and returns their ids. */
export async function lockListed(tx: Tx, channel: Channel | null = null): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Listing"
    WHERE status = ANY(${LISTED}::"ListingStatus"[])
      AND (${channel}::"Channel" IS NULL OR channel = ${channel}::"Channel")
    ORDER BY id FOR UPDATE`;
  return rows.map(({ id }) => id);
}

/** As `lockListed`, for those of one channel that sell any of the products. */
export async function lockListedWith(
  tx: Tx,
  channel: Channel,
  productIds: string[],
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Listing"
    WHERE status = ANY(${LISTED}::"ListingStatus"[]) AND id IN (
      SELECT "listingId" FROM "ListingVariation"
      WHERE active AND channel = ${channel}::"Channel" AND "productId" = ANY(${productIds}::uuid[]))
    ORDER BY id FOR UPDATE`;
  return rows.map(({ id }) => id);
}

export async function readSetting(tx: Tx): Promise<Setting> {
  const row = await tx.pricingSetting.findFirstOrThrow({
    orderBy: [{ effectiveFrom: 'desc' }, { id: 'desc' }],
    select: { id: true, markup: true, usdMyrRate: true },
  });
  return { id: row.id, markup: money(row.markup), usdMyrRate: money(row.usdMyrRate) };
}

export async function readLimits(tx: Tx): Promise<Record<Channel, ChannelLimits>> {
  const rows = await tx.channelConfig.findMany();
  return Object.fromEntries(
    rows.map(({ channel, maxTiers, maxVariations, maxPriceRatio }) => [
      channel,
      { maxTiers, maxVariations, maxPriceRatio: maxPriceRatio && money(maxPriceRatio) },
    ]),
  ) as Record<Channel, ChannelLimits>;
}

type VariationRow = Omit<PricedListing, 'id' | 'variations'> &
  Omit<PricedVariation, 'lastPushedPriceMyr' | 'overrideMyr' | 'product'> & {
    listingId: string;
    lastPushedPriceMyr: string | null;
    overrideMyr: string | null;
    productCode: string;
    productDestination: Destination;
    type: ProductType;
    usageDays: number;
    dataGb: number | null;
    netPriceUsd: string;
  };

/** A listing without active variations is left out: it has no prices. */
async function readListings(tx: Tx, ids: string[]): Promise<PricedListing[]> {
  const rows = await tx.$queryRaw<VariationRow[]>`
    SELECT l.id AS "listingId", l.channel::text AS channel, l.title, l.status::text AS status,
      l."limitBreach", l."externalItemId", ld.code AS destination,
      l."productType"::text AS "productType", v.id, v.sku, v."externalSkuId",
      v."pushStatus"::text AS "pushStatus", v."lastPushedPriceMyr"::text, v."productId",
      o1.label AS option1, o2.label AS option2, cp."overrideMyr"::text, p."productCode",
      pd.code AS "productDestination", p.type::text AS type, p."usageDays", p."dataGb",
      p."netPriceUsd"::text
    FROM "Listing" l
    JOIN "Destination" ld ON ld.id = l."destinationId"
    JOIN "ListingVariation" v ON v."listingId" = l.id AND v.active
    JOIN "ListingOption" o1 ON o1.id = v."option1Id"
    JOIN "ListingOption" o2 ON o2.id = v."option2Id"
    JOIN "ProviderProduct" p ON p.id = v."productId"
    JOIN "Destination" pd ON pd.id = p."destinationId"
    LEFT JOIN "ChannelPrice" cp ON cp.channel = v.channel AND cp."productId" = v."productId"
    WHERE l.id = ANY(${ids}::uuid[])
    ORDER BY l.id, v.id`;
  const listings = new Map<string, PricedListing>();
  for (const row of rows) {
    const listing = listings.get(row.listingId) ?? {
      id: row.listingId,
      channel: row.channel,
      title: row.title,
      status: row.status,
      limitBreach: row.limitBreach,
      externalItemId: row.externalItemId,
      destination: row.destination,
      productType: row.productType,
      variations: [],
    };
    listing.variations.push(variationOf(row));
    listings.set(row.listingId, listing);
  }
  return [...listings.values()];
}

/** As the options of listings name it. */
export const dataLabelOf = (dataGb: number | null) =>
  dataGb === null ? 'Unlimited' : `${dataGb}GB`;

const variationOf = (row: VariationRow): PricedVariation => ({
  id: row.id,
  sku: row.sku,
  externalSkuId: row.externalSkuId,
  pushStatus: row.pushStatus,
  lastPushedPriceMyr: row.lastPushedPriceMyr === null ? null : money(row.lastPushedPriceMyr),
  productId: row.productId,
  product: {
    productCode: row.productCode,
    destination: row.productDestination,
    type: row.type,
    usageDays: row.usageDays,
    dataLabel: dataLabelOf(row.dataGb),
    netPriceUsd: money(row.netPriceUsd),
  },
  option1: row.option1,
  option2: row.option2,
  overrideMyr: row.overrideMyr === null ? null : money(row.overrideMyr),
});

/** Lock the listings first, unless it is only to look. Always sends the same statements. */
export async function readPriceBook(tx: Tx, listingIds: string[]): Promise<PriceBook> {
  const setting = await readSetting(tx);
  const limits = await readLimits(tx);
  return { setting, limits, listings: await readListings(tx, listingIds) };
}

export const withOverrides = (
  book: PriceBook,
  channel: Channel,
  overrides: Map<string, Decimal | null>,
): PriceBook => ({
  ...book,
  listings: book.listings.map((listing) => ({
    ...listing,
    variations: listing.variations.map((variation) =>
      listing.channel === channel && overrides.has(variation.productId)
        ? { ...variation, overrideMyr: overrides.get(variation.productId)! }
        : variation,
    ),
  })),
});

export const priceOf = (
  rule: PricingRule,
  { product, overrideMyr }: { product: { netPriceUsd: Decimal }; overrideMyr: Decimal | null },
): Decimal => effectivePrice(defaultPrice(product.netPriceUsd, rule), overrideMyr);

/** As `priceOf`, but a default price is not rounded. */
const exactPriceOf = (rule: PricingRule, { product, overrideMyr }: PricedVariation): Decimal =>
  overrideMyr ?? product.netPriceUsd.times(money(rule.markup)).times(money(rule.usdMyrRate));

/** What one eSIM costs us, not rounded, so that a price can be compared with it. */
export const costMyr = (netPriceUsd: Decimal, usdMyrRate: Decimal): Decimal =>
  netPriceUsd.times(usdMyrRate);

/** How far a price is under the cost, or zero. */
export function lossOf(
  setting: Pick<Setting, 'markup' | 'usdMyrRate'>,
  priced: { product: { netPriceUsd: Decimal }; overrideMyr: Decimal | null },
): Decimal {
  const loss = costMyr(priced.product.netPriceUsd, setting.usdMyrRate).minus(priceOf(setting, priced));
  return loss.greaterThan('0') ? loss : money('0');
}

const LIMIT_CODES = ['TOO_MANY_TIERS', 'TOO_MANY_VARIATIONS', 'PRICE_RATIO'] as const;

/** A listing that breaks a limit of its channel. */
export interface BrokenLimit {
  listingId: string;
  channel: Channel;
  title: string;
  violation: LimitViolation;
  /** Of the whole listing. */
  highest: PriceTag;
  lowest: PriceTag;
}

interface PriceTag {
  productCode: string;
  sku: string;
  /** Such as "1GB, 4 Days". */
  variation: string;
  priceMyr: string;
}

/** Its labels aren't a matter of prices, so other violations are left out. */
export function brokenLimits(book: PriceBook, listing: PricedListing): BrokenLimit[] {
  const { id, channel, title, destination, productType, variations } = listing;
  const drafts: VariationDraft[] = variations.map((variation) => ({
    productCode: variation.product.productCode,
    option1: variation.option1,
    option2: variation.option2,
    priceMyr: priceOf(book.setting, variation),
  }));
  const violations = validateListing(
    book.limits[channel],
    {
      channel,
      destination,
      type: productType,
      title,
      tier1Name: 'Data',
      tier2Name: 'Days',
      variations: drafts,
    },
    new Map(variations.map(({ product }) => [product.productCode, product])),
  ).filter(({ code }) => (LIMIT_CODES as readonly string[]).includes(code));
  if (violations.length === 0) return [];
  const [lowest, highest] = extremes(book, listing, priceOf);
  const tagOf = (variation: PricedVariation): PriceTag => ({
    productCode: variation.product.productCode,
    sku: variation.sku,
    variation: `${variation.option1}, ${variation.option2}`,
    priceMyr: toText(priceOf(book.setting, variation)),
  });
  return violations.map((violation) => ({
    listingId: id,
    channel,
    title,
    violation,
    highest: tagOf(highest),
    lowest: tagOf(lowest),
  }));
}

function extremes({ setting }: PriceBook, listing: PricedListing, price: typeof exactPriceOf) {
  const byPrice = [...listing.variations].sort((a, b) =>
    price(setting, a).comparedTo(price(setting, b)),
  );
  return [byPrice[0]!, byPrice.at(-1)!] as const;
}

/**
 * The limits that `after` breaks and `before` didn't, or not as badly: a listing that was in breach
 * may be improved in steps. Both hold the same listings with the same variations.
 *
 * `ignoreRounding` is for a change of the rule: that moves all default prices alike, so in a listing
 * that is in breach already, rounding alone doesn't make it worse.
 */
export function newlyBroken(
  before: PriceBook,
  after: PriceBook,
  { ignoreRounding = false } = {},
): BrokenLimit[] {
  const price = ignoreRounding ? exactPriceOf : priceOf;
  const old = new Map(before.listings.map((listing) => [listing.id, listing]));
  return after.listings.flatMap((listing) => {
    const broken = brokenLimits(after, listing);
    if (broken.length === 0) return [];
    const was = old.get(listing.id)!;
    const codes = brokenLimits(before, was).map(({ violation }) => violation.code);
    const isWorse = {
      PRICE_RATIO: () => hasWorseRatio([before, was], [after, listing], price),
      TOO_MANY_VARIATIONS: () => isStricter(before, after, listing.channel, 'maxVariations'),
      TOO_MANY_TIERS: () => false,
    };
    return broken.filter(({ violation: { code } }) =>
      codes.includes(code) ? isWorse[code as keyof typeof isWorse]() : true,
    );
  });
}

type Priced = [PriceBook, PricedListing];

/** Either the ratio has grown, or what is allowed has shrunk. */
function hasWorseRatio(
  [before, was]: Priced,
  [after, is]: Priced,
  price: typeof exactPriceOf,
): boolean {
  const [oldLow, oldHigh] = extremes(before, was, price).map((each) => price(before.setting, each));
  const [low, high] = extremes(after, is, price).map((each) => price(after.setting, each));
  // Multiplied, not divided: exact, and safe with a price of zero.
  if (high!.times(oldLow!).greaterThan(oldHigh!.times(low!))) return true;
  return isStricter(before, after, is.channel, 'maxPriceRatio');
}

function isStricter(
  before: PriceBook,
  after: PriceBook,
  channel: Channel,
  limit: 'maxVariations' | 'maxPriceRatio',
): boolean {
  const [was, is] = [before.limits[channel][limit], after.limits[channel][limit]];
  if (was === null || is === null) return is !== null;
  return money(String(is)).lessThan(String(was));
}

/** The variations whose price is another one in `after`. */
export function changedPrices(before: PriceBook, after: PriceBook): PricedVariation[] {
  const old = new Map(
    before.listings.flatMap(({ variations }) =>
      variations.map((variation) => [variation.id, priceOf(before.setting, variation)]),
    ),
  );
  return after.listings.flatMap(({ variations }) =>
    variations.filter(
      (variation) => !old.get(variation.id)?.equals(priceOf(after.setting, variation)),
    ),
  );
}

