import { apiFetch, withQuery } from '../api.ts';
import type { Channel } from './orders.ts';

/** When we last read what the provider sells. */
export interface CatalogueState {
  /** The last run that worked. Null if there was none yet. */
  checkedAt: string | null;
  /** A run after that one which failed. */
  failedAt: string | null;
  isChecking: boolean;
}
export const CATALOGUE = '/admin/catalogue';

/** What a run found. */
export interface CatalogueReport {
  products: number;
  /** Rows that could not be read. */
  rejected: number;
  inserted: number;
  costChanged: number;
  delisted: number;
  /** Prices that are under the cost now and weren't before. */
  belowCost: Record<Channel, number>;
  /** Listings that went over a limit. */
  breached: number;
}

/** The API answers once the provider's whole catalogue is read. next.config.ts waits longer. */
const CHECK_MS = 180_000;
export const checkCatalogue = () =>
  apiFetch<CatalogueReport>(`${CATALOGUE}/sync`, { method: 'POST', body: '{}' }, CHECK_MS);

/** Only with profit.view. */
export interface CostChange {
  id: string;
  detectedAt: string;
  product: { id: string; productCode: string; name: string };
  oldUsd: string;
  newUsd: string;
}
export const costChangesPath = (query: { cursor?: string; limit?: string }) =>
  withQuery(`${CATALOGUE}/cost-changes`, query);
