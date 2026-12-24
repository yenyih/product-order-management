import type { Channel } from '@esim/domain';

/** The provider's limit on `channelOrderNo`. */
export const MAX_CHANNEL_ORDER_NO = 100;

/** Starts our SKUs and the order numbers we give the provider. */
export const CHANNEL_PREFIX: Record<Channel, string> = {
  SHOPEE: 'SHP',
  LAZADA: 'LZD',
  WEBSITE: 'WEB',
};
