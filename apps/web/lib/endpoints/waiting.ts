import type { Channel } from './orders.ts';

/** How many things wait for someone. The lists with the filters of lib/waiting.ts have them. */
export interface Waiting {
  orders: number;
  /** Those that whoever asks can do something about. */
  refunds: number;
  listingsOverLimit: number;
  listingProblems: number;
  failedImports: number;
  /** In listings that sell there, though the provider doesn't sell them any more. */
  productsOffSale: Record<Exclude<Channel, 'WEBSITE'>, number>;
  pricesNotTaken: Record<Exclude<Channel, 'WEBSITE'>, number>;
  pricesBelowCost: Record<Channel, number>;
}
export const WAITING = '/admin/waiting';
