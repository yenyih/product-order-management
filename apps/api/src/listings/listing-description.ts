import { compareDataLabels, type ProductType } from '@esim/domain';
import { dataLabelOf } from '../pricing/price-book.js';

/** Of one product. */
export interface DescribedProduct {
  usageDays: number;
  validityDays: number;
  dataGb: number | null;
  /** The provider's `activeType`. */
  activation: string | null;
}

/** What buyers read about a listing, made from what it sells. */
export function describeListing(
  { destination, countryCodes, productType }: {
    destination: string;
    countryCodes: string[];
    productType: ProductType;
  },
  products: DescribedProduct[],
): string {
  const data = distinct(products.map(({ dataGb }) => dataLabelOf(dataGb))).sort(compareDataLabels);
  const days = distinct(products.map(({ usageDays }) => usageDays)).sort((a, b) => a - b);
  const validity = distinct(products.map(({ validityDays }) => validityDays)).sort((a, b) => a - b);
  const isDaily = productType === 'DAILY_PACK';
  const isAutomatic =
    products.length > 0 && products.every(({ activation }) => activation === 'AUTO_ACTIVATE');
  return [
    `Travel eSIM for ${destination}, delivered as a QR code.`,
    `Coverage: ${destination} (${countryCodes.join(', ')})`,
    ...(products.length > 0
      ? [
          isDaily ? `Data per day: ${data.join(', ')}` : `Data for the whole stay: ${data.join(', ')}`,
          `Days of use: ${days.join(', ')}`,
          ...(isAutomatic ? ['Activation: automatic, with no code to enter'] : []),
          `Validity: ${validity.join(' or ')} days to start using it`,
        ]
      : []),
  ].join('\n');
}

const distinct = <T>(values: T[]): T[] => [...new Set(values)];
