import type { Bar, Series } from '../components/chart.tsx';
import { channelName } from './codes.ts';
import type { Group, GroupBy, ProductLine, ProfitFigures, RefundFigures } from './endpoints/reports.ts';
import { formatMoney } from './format.ts';
import { dayText } from './periods.ts';

// What the charts of the reports show, and how it is called there.

export const GROUPS: Record<GroupBy, string> = {
  day: 'Day',
  channel: 'Channel',
  destination: 'Destination',
};

export const groupName = (groupBy: GroupBy, { key, name }: { key: string | null; name: string }) =>
  key === null ? name : groupBy === 'day' ? dayText(key) : groupBy === 'channel' ? channelName(key) : name;

const keyOf = ({ key }: { key: string | null }) => key ?? 'unknown';
const myr = (value: string) => formatMoney(value, 'MYR');

export const PROFIT_SERIES: Series[] = [
  { text: 'Final', look: 'solid' },
  { text: 'Estimated', look: 'striped' },
];

export const profitBar = (groupBy: GroupBy, row: Group<ProfitFigures>): Bar => ({
  key: keyOf(row),
  name: groupName(groupBy, row),
  values: [row.finalProfitMyr, row.estimatedProfitMyr],
  figures: [
    ['profit', myr(row.profitMyr)],
    ['final', myr(row.finalProfitMyr)],
    ['estimated', myr(row.estimatedProfitMyr)],
  ],
});

export const rateText = (rate: string | null) => (rate === null ? '–' : `${rate}%`);

export const REFUND_SERIES: Series[] = [{ text: 'Refunded', look: 'solid' }];

export const refundBar = (groupBy: GroupBy, row: Group<RefundFigures>): Bar => ({
  key: keyOf(row),
  name: groupName(groupBy, row),
  values: [row.refundRate],
  figures: [
    ['refunded', rateText(row.refundRate)],
    ['eSIMs refunded', String(row.unitsRefunded)],
    ['eSIMs sold', String(row.unitsSold)],
  ],
});

export type Sort = 'units' | 'profit';
export const SORTS: Record<Sort, string> = { units: 'eSIMs sold', profit: 'Profit' };

export const UNITS_SERIES: Series[] = [{ text: 'Sold', look: 'solid' }];

/** The profit in one piece: its parts can be on both sides of zero, and only one of them is known. */
export const sellerBar = (sort: Sort, row: ProductLine): Bar => {
  const units: [string, string] = ['eSIMs sold', String(row.unitsSold)];
  const profit: [string, string] = ['profit', myr(row.profitMyr)];
  return {
    key: row.productCode ?? 'unknown',
    name: row.name,
    values: [sort === 'units' ? row.unitsSold : row.profitMyr],
    figures: [
      ...(sort === 'units' ? [units, profit] : [profit, units]),
      ['of that estimated', myr(row.estimatedProfitMyr)],
    ],
  };
};

/** For the round numbers of an axis, such as 1,500 or 0.5. */
export const tickNumber = (tick: number) => tick.toLocaleString('en-GB').replace('-', '−');
