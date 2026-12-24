import { withQuery } from '../api.ts';

export interface Product {
  id: string;
  productCode: string;
  name: string;
  destination: { id: string; name: string };
  type: 'DAILY_PACK' | 'DATA_PACK';
  usageDays: number;
  dataGb: number | null;
  option1: string;
  option2: string;
  onSale: boolean;
  /** Only with profit.view. */
  costUsd?: string;
}

export const productsPath = (query: { search?: string; onSale?: string; limit?: string }) =>
  withQuery('/admin/products', query);
