import type { Channel } from './limits.js';
import { type Decimal, fromWireNumber } from './money.js';
import { DESTINATION_NAMES, LISTING_PRESETS, type ListingPreset } from './presets.js';
import { type PricingRule, defaultPrice } from './pricing.js';

export type Destination = 'CN' | 'HK_MO' | 'SG' | 'TH' | 'VN';
export type ProductType = 'DAILY_PACK' | 'DATA_PACK';

export type CatalogueProduct = {
  productCode: string;
  destination: Destination;
  type: ProductType;
  usageDays: number;
  /** '1GB', '100GB' or 'Unlimited'. */
  dataLabel: string;
  netPriceUsd: Decimal;
};

export type VariationDraft = {
  productCode: string;
  option1: string;
  option2: string;
  priceMyr: Decimal;
};

export type ListingDraft = {
  channel: Channel;
  destination: Destination;
  type: ProductType;
  title: string;
  tier1Name: string;
  tier2Name: string;
  variations: VariationDraft[];
};

/** Keyed by the sorted ISO country codes. */
const DESTINATIONS: Record<string, Destination> = {
  CN: 'CN',
  'HK,MO': 'HK_MO',
  SG: 'SG',
  TH: 'TH',
  VN: 'VN',
};

export const DESTINATION_COUNTRY_CODES = Object.fromEntries(
  Object.entries(DESTINATIONS).map(([codes, destination]) => [destination, codes.split(',')]),
) as Record<Destination, string[]>;

export function dayText(days: number): string {
  return days === 1 ? '1 Day' : `${days} Days`;
}

export type Fields = Record<string, unknown>;

export const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null;
export const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
export const isCount = (value: unknown): value is number =>
  Number.isInteger(value) && Number(value) > 0;

/** The rows of a product list response (POST /eSIMApi/v2/products/list). */
export function catalogueRows(json: unknown): unknown[] {
  const list = isFields(json) && isFields(json.data) ? json.data.list : undefined;
  if (!Array.isArray(list)) throw new Error('Catalogue has no data.list array');
  return list;
}

/** Reads the provider's product list response (POST /eSIMApi/v2/products/list). */
export function parseCatalogue(json: unknown): CatalogueProduct[] {
  const seen = new Set<string>();
  return catalogueRows(json).map((item: unknown, index) => {
    const product = parseProductRow(item, index);
    if (seen.has(product.productCode)) {
      throw new Error(`Product ${product.productCode}: duplicate productCode`);
    }
    seen.add(product.productCode);
    return product;
  });
}

/** Reads one row of the provider's list. `index` names a row that has no code. */
export function parseProductRow(item: unknown, index: number): CatalogueProduct {
  if (!isFields(item) || !isText(item.productCode)) {
    throw new Error(`Catalogue item ${index} has no productCode`);
  }
  const { productCode } = item;
  const fail = (problem: string): never => {
    throw new Error(`Product ${productCode}: ${problem}`);
  };
  const { countryCodeList, productType: type, usagePeriod, netPrice } = item;

  const countries = Array.isArray(countryCodeList) ? [...countryCodeList].sort().join() : '';
  const destination = DESTINATIONS[countries] ?? fail(`unknown country set [${countries}]`);
  if (type !== 'DAILY_PACK' && type !== 'DATA_PACK') {
    return fail(`unknown product type ${String(type)}`);
  }
  if (!isCount(usagePeriod)) return fail('usagePeriod must be a positive whole number');
  if (typeof netPrice !== 'number' || !Number.isFinite(netPrice) || netPrice <= 0) {
    return fail('netPrice must be a positive number');
  }

  return {
    productCode,
    destination,
    type,
    usageDays: usagePeriod,
    dataLabel: dataLabel(item, type) ?? fail('cannot tell its data allowance'),
    netPriceUsd: fromWireNumber(netPrice),
  };
}

function dataLabel(item: Fields, type: ProductType): string | null {
  const { highSpeed, ruleDesc, dataTotal, dataUnit } = item;
  if (type === 'DATA_PACK') {
    return isCount(dataTotal) && isText(dataUnit) ? `${dataTotal}${dataUnit}` : null;
  }
  if (isText(highSpeed)) return highSpeed;
  return isText(ruleDesc) && /\bunlimited\b/i.test(ruleDesc) ? 'Unlimited' : null;
}

function presetFor(presets: ListingPreset[], product: CatalogueProduct): ListingPreset {
  const [match, ...others] = presets.filter(
    ({ destinations, type, data, days: [min, max] }) =>
      destinations.includes(product.destination) &&
      type === product.type &&
      data.includes(product.dataLabel) &&
      product.usageDays >= min &&
      product.usageDays <= max,
  );
  if (!match || others.length > 0) {
    const count = match ? others.length + 1 : 0;
    throw new Error(`Product ${product.productCode}: matches ${count} listing presets, needs 1`);
  }
  return match;
}

/** Labels without a number, such as 'Unlimited', come after all others. */
const byNumber = (a: string, b: string): number => {
  const [first, second] = [a, b].map((label) => parseInt(label, 10));
  if (Number.isNaN(first) || Number.isNaN(second)) {
    return Number(Number.isNaN(first)) - Number(Number.isNaN(second));
  }
  return first! - second!;
};

/** The order to show data options in: '1GB' before '10GB', and 'Unlimited' last. */
export const compareDataLabels = byNumber;
/** The order to show day options in, as made by `dayText`. */
export const compareDayLabels = byNumber;

/** Groups every product into one listing of `channel`. Throws rather than leaving one out. */
export function buildListings(
  channel: Channel,
  products: CatalogueProduct[],
  rule: PricingRule,
): ListingDraft[] {
  const presets = LISTING_PRESETS.filter((preset) => preset.channel === channel);
  const matched = products.map((product) => ({ product, preset: presetFor(presets, product) }));

  // Listings come out by destination, day passes first, then in preset order.
  return Object.entries(DESTINATION_NAMES).flatMap(([destination, name]) =>
    presets.flatMap((preset) => {
      const members = matched
        .filter((m) => m.preset === preset && m.product.destination === destination)
        .map((m) => m.product)
        .sort(
          (a, b) => compareDataLabels(a.dataLabel, b.dataLabel) || a.usageDays - b.usageDays,
        );
      const [first] = members;
      if (!first) return [];
      return {
        channel,
        destination: first.destination,
        type: preset.type,
        title: preset.title.replace('{destination}', name),
        tier1Name: 'Data',
        tier2Name: 'Days',
        variations: members.map((product) => ({
          productCode: product.productCode,
          option1: product.dataLabel,
          option2: dayText(product.usageDays),
          priceMyr: defaultPrice(product.netPriceUsd, rule),
        })),
      };
    }),
  );
}
