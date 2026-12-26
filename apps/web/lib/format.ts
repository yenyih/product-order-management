/** The API sends money as text, such as "1234.50". It stays text: this only sets it in type. */
export const formatMoney = (value: string, currency: 'MYR' | 'USD'): string =>
  `${currency} ${formatAmount(value)}`;

/** As `formatMoney`, for a table whose headings have the currency. */
export function formatAmount(value: string): string {
  const match = /^(-?)(\d+)(\.\d+)?$/.exec(value);
  // Shown as it is rather than wrong.
  if (!match) return value;
  const [, sign, whole, decimals = ''] = match;
  const grouped = whole!.replace(/\B(?=(\d{3})+$)/g, ',');
  return `${sign ? '−' : ''}${grouped}${decimals}`;
}

const MALAYSIA = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kuala_Lumpur',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** As "25 Dec 2026, 14:05", in Malaysian time wherever the browser is. */
export const formatTime = (iso: string): string => MALAYSIA.format(new Date(iso));

/**
 * When a day, such as "2026-12-25", starts in Malaysia, as the API takes it. `daysLater` 1 is where
 * it ends. Undefined if it isn't a day of the years 2000 to 2099, which are all the API takes.
 */
export function startOfDay(day: string | undefined, daysLater = 0): string | undefined {
  if (!day || !isLikelyDay(day)) return undefined;
  const start = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(start.getTime())) return undefined;
  start.setUTCDate(start.getUTCDate() + daysLater);
  const midnight = `${start.toISOString().slice(0, 10)}T00:00:00+08:00`;
  // The API counts the years in UTC, where the first day of 2000 starts in 1999.
  return midnight.startsWith('2000-01-01') ? '2000-01-01T08:00:00+08:00' : midnight;
}

export const isLikelyDay = (day: string): boolean => /^20\d\d-\d\d-\d\d$/.test(day);

/** "1 eSIM", "2 eSIMs". */
export const count = (number: number, one: string, many = `${one}s`): string =>
  `${number} ${number === 1 ? one : many}`;
