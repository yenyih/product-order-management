// Days are text such as "2026-12-25", in Malaysia, with both ends of a period included.

export interface Period {
  from: string;
  to: string;
}

const MALAYSIA_IS_AHEAD_MS = 8 * 60 * 60_000;

/** Malaysia has had no summer time since 1981. */
export const today = (now = new Date()): string =>
  new Date(now.getTime() + MALAYSIA_IS_AHEAD_MS).toISOString().slice(0, 10);

function daysLater(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export type Shortcut = 'LAST_30_DAYS' | 'THIS_MONTH' | 'LAST_MONTH' | 'THIS_YEAR';

export const SHORTCUTS: Record<Shortcut, string> = {
  LAST_30_DAYS: 'Last 30 days',
  THIS_MONTH: 'This month',
  LAST_MONTH: 'Last month',
  THIS_YEAR: 'This year',
};

export function shortcuts(day: string): Record<Shortcut, Period> {
  const firstOfMonth = `${day.slice(0, 7)}-01`;
  const endOfLast = daysLater(firstOfMonth, -1);
  return {
    LAST_30_DAYS: { from: daysLater(day, -29), to: day },
    THIS_MONTH: { from: firstOfMonth, to: day },
    LAST_MONTH: { from: `${endOfLast.slice(0, 7)}-01`, to: endOfLast },
    THIS_YEAR: { from: `${day.slice(0, 4)}-01-01`, to: day },
  };
}

/** The first shortcut for exactly this period, or "" if there is none. */
export const shortcutOf = ({ from, to }: Period, day: string): Shortcut | '' =>
  (Object.entries(shortcuts(day)) as [Shortcut, Period][]).find(
    ([, period]) => period.from === from && period.to === to,
  )?.[0] ?? '';

const DAY = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

/** As "25 Dec 2026". */
export const dayText = (day: string): string =>
  /^\d{4}-\d\d-\d\d$/.test(day) ? DAY.format(new Date(`${day}T00:00:00Z`)) : day;
