import { apiPost, withQuery } from '../api.ts';
import type { Channel } from './orders.ts';

/** An order or refund that could not be read from a marketplace for 24 hours. */
export interface FailedFetch {
  id: string;
  channel: Channel;
  kind: string;
  externalId: string;
  requestedAt: string;
  firstTriedAt: string | null;
  attempts: number;
  lastError: string | null;
}

export const fetchesPath = (query: { cursor?: string }) =>
  withQuery('/admin/marketplace-fetches', query);
export const retryFetch = (id: string) => apiPost(`/admin/marketplace-fetches/${id}/retry`);
