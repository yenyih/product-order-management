import { type Channel, buildListings, money, parseCatalogue } from '@esim/domain';

export type Marketplace = Exclude<Channel, 'WEBSITE'>;

export interface MockSku {
  itemId: string;
  skuId: string;
  sku: string;
  title: string;
  variation: string;
  price: string;
}

/** As in the API's seed (apps/api/src/seed.ts), whose ids these must match. A test compares them. */
const PRICING = { markup: money('1.5'), usdMyrRate: money('4.00') };
const PREFIX = { SHOPEE: 'SHP', LAZADA: 'LZD' };

/** The listings that the API's seed says are live on `marketplace`, by SKU. */
export function seededSkus(marketplace: Marketplace, products: unknown[]): Map<string, MockSku> {
  const catalogue = parseCatalogue({ data: { list: products } });
  // Items are numbered over both marketplaces.
  const listings = (['SHOPEE', 'LAZADA'] as const).flatMap((channel) =>
    buildListings(channel, catalogue, PRICING),
  );
  const prefix = PREFIX[marketplace];
  return new Map(
    listings.flatMap(({ channel, title, variations }, index) =>
      channel === marketplace
        ? variations.map(({ productCode, option1, option2, priceMyr }) => {
            const sku = `${prefix}-${productCode}`;
            const itemId = `${prefix}-ITEM-${String(index + 1).padStart(3, '0')}`;
            const variation = `${option1}, ${option2}`;
            const price = priceMyr.toFixed(2);
            return [sku, { itemId, skuId: `${prefix}-SKU-${productCode}`, sku, title, variation, price }];
          })
        : [],
    ),
  );
}
