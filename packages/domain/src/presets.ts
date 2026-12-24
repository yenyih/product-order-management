import type { CatalogueProduct, Destination, ProductType } from './grouping.js';
import type { Channel } from './limits.js';

export const DESTINATION_NAMES: Record<Destination, string> = {
  CN: 'China',
  HK_MO: 'Hong Kong & Macau',
  SG: 'Singapore',
  TH: 'Thailand',
  VN: 'Vietnam',
};

/** One listing pattern. It makes one listing for each of its destinations. */
export type ListingPreset = {
  channel: Channel;
  destinations: Destination[];
  type: ProductType;
  data: CatalogueProduct['dataLabel'][];
  days: [min: number, max: number];
  /** `{destination}` is replaced by the destination's name. */
  title: string;
};

const ALL: Destination[] = ['CN', 'HK_MO', 'SG', 'TH', 'VN'];
const FOUR: Destination[] = ['CN', 'SG', 'TH', 'VN'];
const HK: Destination[] = ['HK_MO'];

const DAILY = ['1GB', '2GB', '3GB'];
const DAILY_FOUR = [...DAILY, 'Unlimited'];
const DAILY_HK = [...DAILY, '100GB'];
const PLAN_SMALL = ['1GB', '3GB', '5GB'];
const PLAN_LARGE = ['10GB', '20GB', '30GB', '50GB'];
const PLAN_ALL = [...PLAN_SMALL, ...PLAN_LARGE];

function preset(
  channel: Channel,
  destinations: Destination[],
  type: ProductType,
  data: string[],
  days: [number, number],
  title: string,
): ListingPreset {
  return { channel, destinations, type, data, days, title };
}

/** Spec sections 4.2 to 4.4. */
export const LISTING_PRESETS: ListingPreset[] = [
  preset('SHOPEE', FOUR, 'DAILY_PACK', DAILY, [1, 3], '{destination} Daily 1GB/2GB/3GB, 1–3 Days'),
  preset(
    'SHOPEE',
    FOUR,
    'DAILY_PACK',
    DAILY,
    [4, 12],
    '{destination} Daily 1GB/2GB/3GB, 4–12 Days',
  ),
  preset(
    'SHOPEE',
    FOUR,
    'DAILY_PACK',
    DAILY,
    [15, 30],
    '{destination} Daily 1GB/2GB/3GB, 15–30 Days',
  ),
  preset(
    'SHOPEE',
    FOUR,
    'DAILY_PACK',
    ['Unlimited'],
    [1, 7],
    '{destination} Unlimited Data, 1–7 Days',
  ),
  preset(
    'SHOPEE',
    FOUR,
    'DAILY_PACK',
    ['Unlimited'],
    [8, 30],
    '{destination} Unlimited Data, 8–30 Days',
  ),
  preset('SHOPEE', HK, 'DAILY_PACK', DAILY, [1, 4], '{destination} Daily 1GB/2GB/3GB, 1–4 Days'),
  preset('SHOPEE', HK, 'DAILY_PACK', DAILY, [5, 14], '{destination} Daily 1GB/2GB/3GB, 5–14 Days'),
  preset(
    'SHOPEE',
    HK,
    'DAILY_PACK',
    DAILY,
    [15, 30],
    '{destination} Daily 1GB/2GB/3GB, 15–30 Days',
  ),
  preset('SHOPEE', HK, 'DAILY_PACK', ['100GB'], [1, 7], '{destination} Daily 100GB, 1–7 Days'),
  preset('SHOPEE', HK, 'DAILY_PACK', ['100GB'], [8, 30], '{destination} Daily 100GB, 8–30 Days'),
  preset(
    'SHOPEE',
    ALL,
    'DATA_PACK',
    PLAN_SMALL,
    [3, 30],
    '{destination} Data Plan 1–5GB, 3–30 Days',
  ),
  preset(
    'SHOPEE',
    ALL,
    'DATA_PACK',
    PLAN_LARGE,
    [3, 30],
    '{destination} Data Plan 10–50GB, 3–30 Days',
  ),

  preset('LAZADA', FOUR, 'DAILY_PACK', DAILY_FOUR, [1, 30], '{destination} Daily eSIM, 1–30 Days'),
  preset('LAZADA', HK, 'DAILY_PACK', DAILY, [1, 14], '{destination} Daily 1GB/2GB/3GB, 1–14 Days'),
  preset(
    'LAZADA',
    HK,
    'DAILY_PACK',
    DAILY,
    [15, 30],
    '{destination} Daily 1GB/2GB/3GB, 15–30 Days',
  ),
  preset('LAZADA', HK, 'DAILY_PACK', ['100GB'], [1, 30], '{destination} Daily 100GB, 1–30 Days'),
  preset(
    'LAZADA',
    ALL,
    'DATA_PACK',
    PLAN_ALL,
    [3, 30],
    '{destination} Data Plan 1–50GB, 3–30 Days',
  ),

  preset('WEBSITE', FOUR, 'DAILY_PACK', DAILY_FOUR, [1, 30], '{destination} Daily eSIM, 1–30 Days'),
  preset('WEBSITE', HK, 'DAILY_PACK', DAILY_HK, [1, 30], '{destination} Daily eSIM, 1–30 Days'),
  preset(
    'WEBSITE',
    ALL,
    'DATA_PACK',
    PLAN_ALL,
    [3, 30],
    '{destination} Data Plan 1–50GB, 3–30 Days',
  ),
];
