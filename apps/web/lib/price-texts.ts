import type { Label } from './codes.ts';
import type { PushStatus } from './endpoints/listings.ts';

/** How a price stands at its marketplace. */
export const PUSH_STATUS: Record<PushStatus, Label> = {
  PENDING: ['Pending', 'busy'],
  SYNCED: ['Synced', 'good'],
  // Refused, or given up after 24 hours without an answer.
  FAILED: ['Not taken', 'bad'],
};
