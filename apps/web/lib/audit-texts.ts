import { attentionTitle, CHANNELS, FETCH_KIND, type Label, ROLES, USAGE } from './codes.ts';
import { formatMoney } from './format.ts';
import { LISTING_STATUS, PRODUCT_TYPES } from './listing-texts.ts';

// The audit log in plain English.

const ACTIONS: Record<string, string> = {
  'user.create': 'Added a user',
  'user.change_role': 'Changed the role of a user',
  'user.disable': 'Disabled a user',
  'user.enable': 'Enabled a user again',
  'user.reset_password': 'Set a new password for a user',
  'settings.pricing': 'Changed the markup or the rate',
  'settings.channel': 'Changed the settings of a channel',
  'price.override': 'Changed a price',
  'price.push': 'Sent prices again',
  'catalogue.sync': 'Checked the provider’s catalogue',
  'listing.create': 'Started a listing',
  'listing.save': 'Changed a listing',
  'listing.publish': 'Published a listing',
  'listing.archive': 'Archived a listing',
  'listing.sync': 'Told the marketplace about a listing again',
  'listing.refused': 'The marketplace refused a listing',
  'listing.held': 'Stopped before a listing could be made twice',
  'listing.given_up': 'Gave a listing up after 24 hours',
  'marketplace_fetch.retry': 'Started a failed import again',
  'order.acknowledge': 'Marked something as settled',
  'order.buy_held_units': 'Bought held eSIMs',
  'order.close_held_units': 'Closed held eSIMs without buying',
  'order.change_buyer_email': 'Corrected the buyer’s email',
  'order.get_page_link': 'Looked at the buyer’s link',
  'order.renew_page_link': 'Ended the buyer’s link, and made a new one',
  'order.identify_item': 'Chose the product of an item',
  'order.mark_sent': 'Marked the link as sent',
  'order.resend_delivery': 'Sent the link to the buyer again',
  'order.retry_confirmation': 'Told the marketplace about an order again',
  'order.retry_found_sale': 'Found that a failed purchase went through',
  'order.retry_purchase': 'Bought an eSIM again',
  'refund.requested': 'A refund was requested',
  'refund.approve': 'Approved a refund',
  'refund.reject': 'Rejected a refund',
  'refund.rejected': 'The marketplace rejected a refund',
  'refund.withdrawn': 'The buyer withdrew a refund',
  'refund.buyer_refunded': 'The buyer was refunded',
  'refund.confirm_units': 'Confirmed which eSIMs a refund is about',
  'refund.auto_confirm_units': 'Found which eSIMs a refund is about',
  'refund.open_for_cancellation': 'Opened a refund for what was cancelled',
  'refund.lines_added': 'More eSIMs were added to a refund',
  'refund.lines_dropped': 'eSIMs were taken out of a refund',
  'refund.amounts_changed': 'The amounts of a refund changed',
  'refund.joined': 'Put two refunds together',
  'refund.check_usage': 'Checked whether refunded eSIMs were used',
  'refund.terminate': 'Asked the provider to end refunded eSIMs',
  'refund.give_up': 'Gave up asking the provider after 24 hours',
  'refund.record_credit': 'Recorded the provider’s credit for a refund',
  'refund.record_spare_credit': 'Recorded the provider’s credit for a spare eSIM',
  'refund.no_credit_needed': 'Found that a refund needs no credit',
};

export const ENTITIES: Record<string, string> = {
  Order: 'Order',
  Listing: 'Listing',
  ProviderProduct: 'Product',
  User: 'User',
  PricingSetting: 'Markup and rate',
  ChannelConfig: 'Channel',
  SyncCursor: 'Catalogue',
  MarketplaceFetch: 'Import',
};

export const actionText = (action: string): string =>
  Object.hasOwn(ACTIONS, action) ? ACTIONS[action]! : `Unknown (${action})`;

const FIELDS: Record<string, string> = {
  active: 'Can log in',
  overrideMyr: 'Override',
  usdMyrRate: 'Rate (MYR for USD 1)',
  estimatedFeePct: 'Channel’s fee (%)',
  maxVariations: 'Most variations',
  maxPriceRatio: 'Dearest over cheapest, at most',
  failed: 'Prices not taken',
  destinationId: 'Destination',
  tier1Name: 'First tier',
  tier2Name: 'Second tier',
  options1: 'Data options',
  options2: 'Day options',
  variationCount: 'Variations',
  productType: 'Type',
  added: 'Products added',
  removed: 'Products taken out',
  products: 'Products read',
  rejected: 'Could not be read',
  inserted: 'New products',
  costChanged: 'With a new cost',
  delisted: 'Off sale',
  belowCost: 'Below cost now',
  breached: 'Listings over a limit',
  unitIds: 'eSIMs',
  cancelledUnitIds: 'eSIMs cancelled',
  purchaseIds: 'Purchases',
  factIds: 'Reports',
  lineIds: 'eSIMs of the refund',
  lines: 'eSIMs of the refund',
  codes: 'What it was about',
  sku: 'SKU',
  attemptNo: 'Attempt',
  failureCode: 'Provider’s code',
  buyerRefundMyr: 'Buyer gets',
  providerCreditUsd: 'Provider’s credit',
  usage: 'Use',
  usageAtRequest: 'Use',
  usageUnknown: 'Use not known',
  result: 'Ending it',
  question: 'Asked about',
  from: 'Refunds put into this one',
  unnamed: 'eSIMs to confirm again',
  toConfirm: 'eSIMs to confirm',
  externalId: 'Number',
  lastError: 'Last problem',
  attempts: 'Tries',
};

/** "someNewField" as "Some new field". */
const labelOf = (name: string): string =>
  FIELDS[name] ??
  CHANNELS[name as keyof typeof CHANNELS] ??
  name.charAt(0).toUpperCase() +
    name.slice(1).replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`);

const textsOf = (labels: Record<string, Label>) =>
  Object.fromEntries(Object.entries(labels).map(([code, [text]]) => [code, text]));

const VALUES: Record<string, string> = {
  ...CHANNELS,
  ...ROLES,
  ...PRODUCT_TYPES,
  ...FETCH_KIND,
  ...textsOf(LISTING_STATUS),
  ...textsOf(USAGE),
  // How ending an eSIM at the provider went, in short.
  DONE: 'Done',
  NOT_SUPPORTED: 'Not possible for this kind',
  NOT_ALLOWED: 'Not allowed in its present state',
  NOT_USED: 'Not possible before it is used',
  MISMATCH: 'It and its order do not belong together',
  // What the provider was asked.
  usage: 'Use',
  termination: 'Ending it',
  // Fields that are named, and not shown.
  buyerEmail: 'The buyer’s email',
};

const ID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
const isId = (value: unknown) => typeof value === 'string' && ID.test(value);

type Names = ReadonlyMap<string, string>;

/** Undefined for what says nothing to a reader, such as an id. */
function valueText(name: string, value: unknown, names: Names): string | undefined {
  // A thing that was not there yet has no name either.
  if (value === undefined || (value === null && /Id$/.test(name))) return undefined;
  if (value === null || value === '') return 'none';
  if (Array.isArray(value)) return listText(name, value, names);
  if (typeof value === 'object') return partsText(value, names, labelOf(name));
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  const text = String(value as string | number);
  if (isId(text)) return names.get(text);
  if (/Myr$/.test(name)) return formatMoney(text, 'MYR');
  if (/Usd$/.test(name)) return formatMoney(text, 'USD');
  return Object.hasOwn(VALUES, text) ? VALUES[text] : text;
}

function listText(name: string, values: unknown[], names: Names): string {
  if (values.length === 0) return 'none';
  if (name === 'codes') return values.map((code) => attentionTitle(String(code))).join('; ');
  const texts = values.map((each) => valueText(name, each, names));
  // Ids, which are only good for counting.
  if (texts.some((text) => text === undefined || text === '')) return String(values.length);
  return texts.join(values.some((each) => typeof each === 'object') ? '; ' : ', ');
}

/** `outer`: what it is all called, which its parts don't say again. */
const partsText = (value: object, names: Names, outer: string): string =>
  Object.entries(value)
    .flatMap(([name, each]) => {
      const text = valueText(name, each, names);
      if (text === undefined) return [];
      const label = labelOf(name);
      return [label === outer ? text : `${label}: ${text}`];
    })
    .join(', ');

const ORDER = Object.keys(FIELDS);
/** As in FIELDS, after those that need no text there: the database keeps no order. */
const byField = (a: string, b: string) => ORDER.indexOf(a) - ORDER.indexOf(b);

export interface Change {
  label: string;
  before?: string;
  after?: string;
}

/**
 * What an entry says was there before and after. What stayed the same is left out, unless it says
 * what the entry is about: the channel. `names`: of ids that a reader knows.
 */
export function changesOf(before: unknown, after: unknown, names: Names): Change[] {
  const old = Object(before) as Record<string, unknown>;
  const now = Object(after) as Record<string, unknown>;
  return [...new Set([...Object.keys(old), ...Object.keys(now)])].sort(byField).flatMap((name) => {
    const texts = {
      before: valueText(name, old[name], names),
      after: valueText(name, now[name], names),
    };
    if (texts.before === undefined && texts.after === undefined) return [];
    const label = labelOf(name);
    if (texts.before !== texts.after) return [{ label, ...texts }];
    return name === 'channel' ? [{ label, after: texts.after }] : [];
  });
}
