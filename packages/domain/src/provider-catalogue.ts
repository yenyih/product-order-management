import {
  type CatalogueProduct,
  type Fields,
  catalogueRows,
  isCount,
  isFields,
  isText,
  parseProductRow,
} from './grouping.js';
import { money } from './money.js';

/** One product as we store it. */
export type ProviderProductInput = Omit<CatalogueProduct, 'dataLabel'> & {
  validityDays: number;
  /** Null exactly when unlimited. */
  dataGb: number | null;
  isUnlimited: boolean;
  cardType?: string;
  raw: Fields;
};

export type RejectedProduct = {
  /** Null when the row doesn't say which product it is. */
  productCode: string | null;
  reason: string;
};

const GIGABYTES = /^([1-9]\d*)GB$/;
/** The most the netPriceUsd column, Decimal(12,2), can hold. */
const LARGEST_PRICE = money('9999999999.99');

function toInput(item: unknown, index: number): ProviderProductInput {
  const { dataLabel, ...product } = parseProductRow(item, index);
  const row = item as Fields;
  const fail = (problem: string): never => {
    throw new Error(`Product ${product.productCode}: ${problem}`);
  };

  // Storing either would round the price or fail the whole bulk write.
  const { netPriceUsd } = product;
  if (netPriceUsd.decimalPlaces() > 2) return fail('netPrice has more than 2 decimals');
  if (netPriceUsd.greaterThan(LARGEST_PRICE)) return fail('netPrice is too large');

  const { validityPeriod, cardType } = row;
  if (!isCount(validityPeriod)) return fail('validityPeriod must be a positive whole number');
  const isUnlimited = dataLabel === 'Unlimited';
  const gigabytes = GIGABYTES.exec(dataLabel)?.[1];
  if (!isUnlimited && !gigabytes) return fail(`data allowance ${dataLabel} is not in GB`);

  return {
    ...product,
    validityDays: validityPeriod,
    dataGb: isUnlimited ? null : Number(gigabytes),
    isUnlimited,
    ...(isText(cardType) && { cardType }),
    raw: row,
  };
}

/**
 * Splits the provider's product list response into the rows we can use and those we can't, so one
 * bad row doesn't stop the rest. Throws only when there is no list at all.
 */
export function splitCatalogue(json: unknown): {
  products: ProviderProductInput[];
  rejected: RejectedProduct[];
} {
  const rows = catalogueRows(json);
  const codes = rows.map((row) =>
    isFields(row) && isText(row.productCode) ? row.productCode : null,
  );
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const code of codes) {
    if (code === null) continue;
    if (seen.has(code)) repeated.add(code);
    seen.add(code);
  }

  const products: ProviderProductInput[] = [];
  const rejected: RejectedProduct[] = [...repeated].map((productCode) => ({
    productCode,
    reason: `Product ${productCode}: duplicate productCode`,
  }));
  rows.forEach((row, index) => {
    const productCode = codes[index] ?? null;
    if (productCode !== null && repeated.has(productCode)) return;
    try {
      products.push(toInput(row, index));
    } catch (error) {
      rejected.push({ productCode, reason: (error as Error).message });
    }
  });
  return { products, rejected };
}
