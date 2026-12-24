export const QUEUE_NAMES = [
  'orders',
  'purchases',
  'delivery',
  'prices',
  'refunds',
  'settlements',
  'catalogue',
] as const;
export type QueueName = (typeof QUEUE_NAMES)[number];

export type OutboxType =
  | 'inbound.received'
  | 'order.fetch'
  | 'purchase.requested'
  | 'esim.issued'
  | 'order.fulfilled'
  | 'listing.prices_changed'
  | 'listing.publish_requested'
  | 'refund.changed'
  | 'finance.stale';

export const QUEUE_OF: Record<OutboxType, QueueName> = {
  'inbound.received': 'orders',
  'order.fetch': 'orders',
  'purchase.requested': 'purchases',
  'esim.issued': 'delivery',
  'order.fulfilled': 'delivery',
  'listing.prices_changed': 'prices',
  'listing.publish_requested': 'prices',
  'refund.changed': 'refunds',
  'finance.stale': 'settlements',
};
export const OUTBOX_TYPES = Object.keys(QUEUE_OF) as OutboxType[];

export interface OutboxEventInput {
  type: OutboxType;
  /** Usually a row id. `order.fetch` uses `<CHANNEL>:ORDER|REFUND:<externalId>`. */
  entityId: string;
}
