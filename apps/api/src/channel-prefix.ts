import type { Channel } from '@esim/domain';

/** Starts our SKUs and the order numbers we give the provider. */
export const CHANNEL_PREFIX: Record<Channel, string> = {
  SHOPEE: 'SHP',
  LAZADA: 'LZD',
  WEBSITE: 'WEB',
};
