import { apiFetch, type Page, withQuery } from '../api.ts';
import type { Channel } from './orders.ts';

export type ProductType = 'DAILY_PACK' | 'DATA_PACK';

export interface Product {
  id: string;
  productCode: string;
  name: string;
  destination: { id: string; name: string };
  type: ProductType;
  usageDays: number;
  dataGb: number | null;
  option1: string;
  option2: string;
  onSale: boolean;
  /** Only with profit.view. */
  costUsd?: string;
}

export const productsPath = (query: {
  search?: string;
  onSale?: string;
  destination?: string;
  productType?: string;
  channel?: string;
  /** Whether no listing of the channel sells it. */
  unlisted?: string;
  cursor?: string;
  limit?: string;
}) => withQuery('/admin/products', query);

/** As one channel sells it. */
export interface OfferedProduct extends Product {
  priceMyr: string;
  /** Which listing sells it there now, or is being published with it. */
  listing: { id: string; title: string; status: string } | null;
}

/** The rest only if a channel was asked for. */
export type ProductRow = Product & Partial<OfferedProduct>;

/** For `readOffered`: every product of one destination and type. */
export const offeredPath = (query: {
  channel: Channel;
  destination: string;
  productType: ProductType;
}) => withQuery('/admin/products', { ...query, limit: '100' });

/** All pages of the list. The largest there is has 120 products. */
export async function readOffered(path: string): Promise<OfferedProduct[]> {
  const { items, nextCursor } = await apiFetch<Page<OfferedProduct>>(path);
  if (nextCursor === null) return items;
  // `path` has a query already.
  const query = new URLSearchParams(path.split('?')[1]);
  query.set('cursor', nextCursor);
  return [...items, ...(await readOffered(`${path.split('?')[0]}?${query}`))];
}
