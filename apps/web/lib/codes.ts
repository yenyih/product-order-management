import { ApiError } from './api.ts';
import type { Role } from './endpoints/auth.ts';
import type {
  AttentionCode,
  Channel,
  Delivery,
  FinanceState,
  OrderStatus,
  PurchaseStatus,
  RefundStatus,
  UnitStatus,
} from './endpoints/orders.ts';
import type { CreditStatus, Usage } from './endpoints/refunds.ts';
import { formatMoney } from './format.ts';

// Every code of the API in plain English. Screens never show a code by itself: what isn't here yet
// is shown as "Unknown" with the code behind it, so that staff can report it.

/** What a colour says. The words always say it too. */
export type Tone = 'neutral' | 'busy' | 'good' | 'warning' | 'bad';
export type Label = [text: string, tone: Tone];

export const CHANNELS: Record<Channel, string> = {
  WEBSITE: 'Website',
  SHOPEE: 'Shopee',
  LAZADA: 'Lazada',
};

export const ROLES: Record<Role, string> = {
  ADMIN: 'Admin',
  OPERATIONS: 'Operations',
  FINANCE: 'Finance',
};

export const ORDER_STATUS: Record<OrderStatus, Label> = {
  NEEDS_ATTENTION: ['Needs attention', 'warning'],
  PENDING_PAYMENT: ['Not paid yet', 'neutral'],
  PROCESSING: ['In progress', 'busy'],
  PARTIALLY_DELIVERED: ['Partly delivered', 'busy'],
  DELIVERED: ['Delivered', 'good'],
  CANCELLED: ['Cancelled', 'neutral'],
  REFUNDED: ['Refunded', 'neutral'],
};

export const UNIT_STATUS: Record<UnitStatus, Label> = {
  PENDING: ['Not bought yet', 'neutral'],
  PURCHASING: ['Being bought', 'busy'],
  ISSUED: ['Ready to send', 'busy'],
  DELIVERED: ['Delivered', 'good'],
  FAILED: ['Purchase failed', 'bad'],
  CANCELLED: ['Cancelled', 'neutral'],
  REFUNDED: ['Refunded', 'neutral'],
};

export const PURCHASE_STATUS: Record<PurchaseStatus, Label> = {
  CREATED: ['Not sent yet', 'neutral'],
  SUBMITTED: ['Waiting for the provider', 'busy'],
  SUCCEEDED: ['Bought', 'good'],
  FAILED: ['Failed', 'bad'],
  SURPLUS: ['Spare eSIM', 'warning'],
  CANCELLED: ['Not sent, cancelled', 'neutral'],
};

export const REFUND_STATUS: Record<RefundStatus, Label> = {
  REQUESTED: ['Requested', 'warning'],
  APPROVED: ['Approved', 'busy'],
  BUYER_REFUNDED: ['Buyer refunded', 'busy'],
  CLOSED: ['Closed', 'good'],
  REJECTED: ['Rejected', 'neutral'],
  WITHDRAWN: ['Withdrawn', 'neutral'],
};

export const FINANCE_STATE: Record<FinanceState, Label> = {
  ESTIMATED: ['Estimated', 'warning'],
  FINAL: ['Final', 'good'],
};

export const DELIVERY_STATUS: Record<Delivery['status'], Label> = {
  PENDING: ['Being sent', 'busy'],
  SENT: ['Sent', 'good'],
  FAILED: ['Not sent', 'bad'],
};

export const DELIVERY_MEDIUM: Record<Delivery['medium'], string> = {
  EMAIL: 'Email',
  CHAT: 'Marketplace chat',
  STAFF_LINK: 'Link sent by staff',
};

export const USAGE: Record<Usage, Label> = {
  NOT_ACTIVATED: ['Not activated', 'good'],
  USED: ['Used', 'warning'],
  UNKNOWN: ['Use not known', 'warning'],
};

export const CREDIT_STATUS: Record<CreditStatus, Label> = {
  NOT_NEEDED: ['No credit needed', 'neutral'],
  PENDING: ['Credit not recorded', 'warning'],
  RECORDED: ['Credit recorded', 'good'],
};

export const FETCH_KIND: Record<string, string> = { ORDER: 'Order', REFUND: 'Refund' };

/** Short, for lists and headings. The order's page adds the API's own explanation. */
export const ATTENTION: Record<AttentionCode, string> = {
  UNKNOWN_SKU: 'Choose the product of an item',
  ORDER_CHANGED: 'Compare with the marketplace: it reports something else',
  CANCELLED_AFTER_PURCHASE: 'Settle the refund: cancelled after we bought',
  PAID_AFTER_CANCEL: 'Check the buyer’s money: paid after cancelling',
  PURCHASE_FAILED: 'Buy again: a purchase failed',
  LATE_PURCHASE: 'Check: a failed purchase went through after all',
  SURPLUS_ESIM: 'Claim a credit: we were sold a spare eSIM',
  BOUGHT_FOR_ENDED_UNIT: 'Claim a credit: bought for a cancelled or refunded unit',
  ESIM_CONFLICT: 'Ask the provider: it reported two different eSIMs',
  PURCHASE_DELAYED: 'Wait or ask the provider: an eSIM is late',
  NO_BUYER_EMAIL: 'Send the link: we can’t reach the buyer',
  FIRST_SEEN_LATE: 'Check whether the buyer was served without us',
  CONFIRM_FAILED: 'Confirm the order in the marketplace',
  DELIVERY_FAILED: 'Send again: the message to the buyer failed',
  REFUND_NEEDS_UNIT: 'Confirm which eSIM is refunded',
  ACTIVATED_AFTER_REFUND: 'Check: a refunded eSIM is in use',
  REFUND_CONFLICT: 'Compare the refund with the marketplace',
};

/** How ending a refunded eSIM at the provider went. */
const TERMINATION: Record<string, string> = {
  DONE: 'The provider has ended this eSIM. It no longer works.',
  NOT_SUPPORTED:
    'The provider can’t end this kind of eSIM. A buyer who saved the QR code can still use it.',
  NOT_ALLOWED: 'The provider does not allow ending this eSIM in its present state.',
  NOT_USED: 'Not used so far, so the provider can’t end it yet. We try again if it is activated.',
  MISMATCH:
    'The provider says that this eSIM and its order do not belong together. Ask the provider.',
  FAILED: 'Ending this eSIM failed for 24 hours. Ask the provider to end it.',
};

/** The provider's words for an eSIM on a phone. */
const PROFILE_STATE: Record<string, string> = {
  Released: 'Not installed',
  Downloaded: 'Being installed',
  Installed: 'Installed',
  Enabled: 'Installed and on',
  Disabled: 'Installed, switched off',
  Deleted: 'Deleted from the phone',
  Error: 'Error on the phone',
  Unavailable: 'Withdrawn by the provider',
};

/**
 * Why a purchase failed, or what else the provider says when it won't do something: its codes
 * (docs/provider-api.md), and one of ours. The cause, and what to do about it. They are apart, as
 * the advice is not always safe to follow: see purchase-note.ts.
 */
const PROVIDER_FAILURE: Record<string, [cause: string, advice: string]> = {
  NOT_FOUND: ['the provider has no record of this order', 'Buy it again'],
  '0429': ['the provider got too many requests from us', 'Buy again in a few minutes'],
  '1003': [
    'the provider found our request incomplete or wrong',
    'Report this to whoever runs this system',
  ],
  '2000': ['the provider’s service was not available', 'Buy again later'],
  '2001': ['the provider does not allow our account to do this', 'Ask the provider'],
  '2003': ['the provider did not accept our access', 'Buy again, and ask the provider if it stays'],
  '2004': ['the provider did not accept our access', 'Buy again, and ask the provider if it stays'],
  '4000': ['the provider had an error', 'Buy again, and ask the provider if it stays'],
  '4001': ['the provider does not know this product', 'Ask the provider, or refund the buyer'],
  '4002': ['the provider no longer sells this product', 'Refund the buyer'],
  '4009': ['the provider has no price for us for this product', 'Ask the provider, then buy again'],
  '4010': ['our balance at the provider is too low', 'Top it up, then buy again'],
  '4013': [
    'the provider does not sell this product to us',
    'Ask the provider, or refund the buyer',
  ],
  '4068': ['the provider is still counting the data used', 'Check again later'],
  '5000': ['the provider could not do it', 'Buy again later, or ask the provider'],
  '5001': [
    'the provider says that this eSIM and its order do not belong together',
    'Ask the provider',
  ],
  '5002': ['the provider says that it has no such order', 'Ask the provider'],
  '5003': ['the provider does not allow this in the order’s present state', 'Ask the provider'],
  '5005': ['the provider cannot report the use of this kind of eSIM', 'Decide without it'],
  '5013': [
    'our account at the provider has no currency set',
    'Ask the provider to set it, then buy again',
  ],
  '5044': ['the provider has no eSIM card available', 'Buy again later, or refund the buyer'],
  '6001': [
    'the provider cannot end this kind of eSIM',
    'Check with the provider before relying on it being off',
  ],
};

const lookUp = (texts: Record<string, string>, code: string): string =>
  Object.hasOwn(texts, code) ? texts[code]! : `Unknown (${code})`;

/** The text and tone of a status. */
export const labelOf = (labels: Record<string, Label>, code: string): Label =>
  Object.hasOwn(labels, code) ? labels[code]! : [`Unknown (${code})`, 'neutral'];

export const channelName = (channel: string) => lookUp(CHANNELS, channel);

/**
 * `open`: every code that is open on the same order. While the provider contradicts itself, the eSIM
 * it has reported may be the one of a failed purchase, so nothing may say to buy again. Nor if it may
 * be a cancelled eSIM whose purchase failed.
 */
export function attentionTitle(code: string, open: readonly string[] = []): string {
  if (code === 'PURCHASE_FAILED') {
    if (open.includes('ESIM_CONFLICT')) return 'Ask the provider first: a purchase failed';
    if (open.includes('CANCELLED_AFTER_PURCHASE')) return 'Look at it: a purchase failed';
  }
  return lookUp(ATTENTION, code);
}

export const terminationText = (result: string) => lookUp(TERMINATION, result);
export const profileText = (state: string) => lookUp(PROFILE_STATE, state);

export function purchaseFailure(code: string): { cause: string; advice: string } {
  const [cause, advice] = Object.hasOwn(PROVIDER_FAILURE, code)
    ? PROVIDER_FAILURE[code]!
    : [`the provider could not complete it (${code})`, 'Ask the provider what went wrong'];
  return { cause, advice };
}

/** The options of a select: `any` first, which leaves the filter off. */
export const optionsOf = (
  texts: Record<string, string | Label>,
  any: string,
): [string, string][] => [
  ['', any],
  ...Object.entries(texts).map(([code, text]): [string, string] => [
    code,
    typeof text === 'string' ? text : text[0],
  ]),
];

/** Why a message wasn't sent. */
export function deliveryFailure(error: string): string {
  // Marks a try that no longer counts, as after the address was corrected.
  const code = error.replace(/^RESET: /, '');
  if (code === 'TAKEN_OVER') return 'it was interrupted, and tried again';
  if (code === 'MAIL_TIMEOUT' || code === 'MAIL_UNREACHABLE' || code === 'MAIL_ERROR') {
    return 'the mail service did not answer';
  }
  const status = /^MAIL_HTTP_(\d+)$/.exec(code)?.[1];
  if (status) return `the mail service refused it (${status})`;
  if (code.startsWith('CHAT: ')) return chatFailure(code.slice(6));
  return code ? `reason: ${code}` : 'no reason given';
}

/** Codes of a marketplace that say it could not do it just now, not that it won't. */
const PASSING = new Set([
  'error_server',
  'error_inner',
  'error_network',
  'error_system_busy',
  'error_limit',
  'error_rate_limit',
  'ApiCallLimit',
]);

/** What is wrong with our own access to a shop, and who can put it right. */
const ACCESS: [reason: RegExp, whatToDo: string][] = [
  [
    /refresh token was refused|IllegalRefreshToken/,
    'an admin has to have the seller authorise the shop again',
  ],
  [
    /stored tokens cannot be read/,
    'whoever runs this system has to check the key that the access is stored with',
  ],
  [
    /^(error_sign|error_partner_key_expired|error_auth)$/,
    'whoever runs this system has to check the app’s key at the marketplace',
  ],
  // The second is how Shopee spells it.
  [
    /^(invalid_access_token|invalid_acceess_token|IllegalAccessToken)$/,
    'if it stays, an admin has to have the seller authorise the shop again',
  ],
];

/**
 * The API stores what was wrong with a chat message in one text: an HTTP status, the name of a
 * failed connection, some words of its own, or else the marketplace's error code.
 */
function chatFailure(reason: string): string {
  const access = ACCESS.find(([pattern]) => pattern.test(reason));
  if (access) return `our access to the shop has a problem: ${access[1]}`;
  if (/timeout|timedout/i.test(reason)) return 'the marketplace’s chat did not answer in time';
  if (/^(E[A-Z_]+|UND_ERR\w*|TypeError|AbortError)$/.test(reason)) {
    return 'the marketplace’s chat could not be reached';
  }
  if (/^HTTP (5\d\d|429)$/.test(reason) || PASSING.has(reason)) {
    return `the marketplace’s chat was not working (${reason})`;
  }
  if (reason.startsWith('unreadable')) {
    return 'the answer of the marketplace’s chat could not be read';
  }
  if (reason === 'another worker is still renewing it') {
    return 'our access to the marketplace was being renewed';
  }
  if (reason === 'unknown error') return 'something went wrong on the way to the marketplace’s chat';
  return `the marketplace’s chat refused it (${reason})`;
}

/** The messages of the API's input checks that staff meet, in plain words. */
const PLAIN: [message: RegExp, plain: string][] = [
  [/^Too small: expected string to have >=1 characters$/, 'Fill this in'],
  [/^Invalid input: expected \w+, received undefined$/, 'Fill this in'],
  [/^Too big: expected string to have <=(\d+) characters$/, 'Use at most $1 characters'],
  [/^Use text with at most 2 decimals.*/, 'Enter an amount such as 17.28'],
  [/^Use text with at most 6 decimals.*/, 'Enter a number such as 4.05'],
  [/^Too small: expected string to have >=(\d+) characters$/, 'Use at least $1 characters'],
  [/^Too big: expected \w+ to be <=?([\d.]+)$/, 'Use $1 or less'],
  [/^Is before from$/, 'This day is before the first one'],
  [/^The period has more than (\d+) days$/, 'A report covers at most $1 days'],
];

const inPlainWords = (message: string): string => {
  const known = PLAIN.find(([pattern]) => pattern.test(message));
  return known ? message.replace(...known) : message;
};

/** What the API found wrong with each field of the input, by the field's name in the request. */
export function fieldErrors(error: unknown): Map<string, string> {
  const fields = new Map<string, string>();
  for (const { path, message } of problemsOf(error)) {
    const before = fields.get(path);
    fields.set(path, before ? `${before}. ${message}` : message);
  }
  return fields;
}

function problemsOf(error: unknown): { path: string; message: string }[] {
  if (!(error instanceof ApiError) || error.code !== 'INVALID_INPUT') return [];
  const details: unknown[] = Array.isArray(error.details) ? error.details : [];
  return details.flatMap((detail) => {
    const { path, message } = Object(detail) as { path?: unknown; message?: unknown };
    if (typeof message !== 'string') return [];
    return [{ path: typeof path === 'string' ? path : '', message: inPlainWords(message) }];
  });
}

/**
 * An error of the API for staff. `lines` say more, such as what is wrong with the input, leaving out
 * what is shown `atFields`. `open`: the codes that are open on the order it is about, as the API
 * names only those it was asked about.
 */
export function errorText(
  error: unknown,
  atFields: readonly string[] = [],
  open: readonly string[] = [],
): { text: string; lines: string[]; link?: { href: string; text: string } } {
  if (!(error instanceof ApiError)) {
    return { text: 'Something went wrong on this page. Reload it, then try again.', lines: [] };
  }
  const { code, message, details } = error;
  const parts: unknown[] = Array.isArray(details) ? details : [];
  switch (code) {
    // Its own message names the codes.
    case 'CODE_NEEDS_WORK':
      return { text: 'Something still has to be done first:', lines: attentionIn(parts, open) };
    case 'CHANGED_SINCE':
      return {
        text: 'This has changed since you opened it. Reload, and look again.',
        lines: attentionIn(parts, open),
      };
    case 'VERSION_CHANGED':
      return {
        text:
          'Someone else has saved this listing since you opened it. Theirs counts, and yours can’t ' +
          'be saved over it. What you entered is still here: copy what you need, then reload, and ' +
          'enter it again.',
        lines: [],
      };
    case 'LISTING_INVALID':
      return {
        text: 'The server did not take it as it is:',
        lines: parts.flatMap((part) => {
          const { message: why } = Object(part) as { message?: unknown };
          return typeof why === 'string' ? [why] : [];
        }),
      };
    case 'PRICE_RATIO':
    case 'TOO_MANY_VARIATIONS':
      return {
        text: 'Nothing is saved, as this would break a limit:',
        lines: parts.map(brokenLimitText),
      };
    // What lists the products also asks to confirm them: see components/below-cost.tsx.
    case 'BELOW_COST':
      return {
        text:
          'This would sell below what the eSIMs cost. Nothing is saved yet: confirm it, or change it.',
        lines: [],
      };
    case 'NOTHING_FAILED':
      return { text: 'These prices were sent again or taken meanwhile. Reload to see.', lines: [] };
    case 'PERHAPS_CREATED':
      return {
        text: `${message}.`,
        lines: [],
        link: { href: String(details), text: 'Look for it in the list (in a new tab)' },
      };
    case 'INVALID_INPUT':
      return {
        text: 'Check what you entered.',
        lines: problemsOf(error)
          .filter(({ path }) => !atFields.includes(path))
          .map(({ message }) => message),
      };
    default:
      return { text: /[.!?:]$/.test(message) ? message : `${message}.`, lines: [] };
  }
}

function attentionIn(details: unknown[], open: readonly string[]): string[] {
  const codes = details.map(String);
  return codes.map((code) => attentionTitle(code, [...codes, ...open]));
}

/** A listing that would break a limit of its channel, as the API describes it. */
export function brokenLimitText(detail: unknown): string {
  const { channel, title, violation, highest, lowest } = detail as {
    channel: string;
    title: string;
    violation: { code: string; message: string };
    highest: { variation: string; priceMyr: string };
    lowest: { variation: string; priceMyr: string };
  };
  const listing = `“${title}” on ${channelName(channel)}`;
  // Only the API's words have the limit.
  const limit = /more than ([\d.]+)×/.exec(violation.message)?.[1];
  if (violation.code !== 'PRICE_RATIO' || !limit) return `${listing}: ${violation.message}.`;
  return (
    `${listing}: ${highest.variation} would cost ${formatMoney(highest.priceMyr, 'MYR')}, and ` +
    `${lowest.variation} ${formatMoney(lowest.priceMyr, 'MYR')}. ` +
    `The dearest may cost at most ${limit} times the cheapest.`
  );
}
