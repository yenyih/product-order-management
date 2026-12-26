'use client';

import { type ReactNode, useState } from 'react';
import { BarChart, ColumnChart } from '@/components/chart';
import { DateField } from '@/components/date-field';
import { SelectField } from '@/components/field';
import { FilterBar } from '@/components/filter-bar';
import { Loaded } from '@/components/loaded';
import { Note, PageHead, Panel } from '@/components/panel';
import { Tabs } from '@/components/tabs';
import { ApiError } from '@/lib/api';
import { CHANNELS, fieldErrors, optionsOf } from '@/lib/codes';
import { type Choices, CHOICES } from '@/lib/endpoints/listings';
import {
  type BestSellers,
  type GroupBy,
  type GroupedReport,
  type ProductFigures,
  type ProfitFigures,
  readReport,
  type RefundFigures,
  type ReportName,
  reportPath,
  type ReportQuery,
} from '@/lib/endpoints/reports';
import { formatAmount } from '@/lib/format';
import { type Shortcut, shortcutOf, SHORTCUTS, shortcuts, today } from '@/lib/periods';
import { useCan } from '@/lib/permissions';
import {
  groupName,
  GROUPS,
  PROFIT_SERIES,
  profitBar,
  rateText,
  REFUND_SERIES,
  refundBar,
  sellerBar,
  type Sort,
  SORTS,
  tickNumber,
  UNITS_SERIES,
} from '@/lib/report-texts';
import { type ApiData, useApi } from '@/lib/use-api';
import { useFilters } from '@/lib/use-filters';
import { type ReportColumn, ReportTable } from './report-table';

export function ReportsPage() {
  if (!useCan('profit.view')) {
    return (
      <>
        <PageHead title="Reports" />
        <Note>Only Finance and admins see the reports.</Note>
      </>
    );
  }
  return <Reports />;
}

const VIEWS: Record<string, ReportName> = { refunds: 'refund-rate', products: 'best-sellers' };
const LIMITS = { '20': '20', '50': '50', '100': '100' };

function Reports() {
  const { get, set } = useFilters();
  // The same day as long as the page is open, so that the period doesn't move at midnight.
  const [day] = useState(() => today());
  const report = VIEWS[get('view') ?? ''] ?? 'profit';
  const usual = shortcuts(day).LAST_30_DAYS;
  const period = { from: get('from') ?? usual.from, to: get('to') ?? usual.to };
  const groupBy = (get('groupBy') ?? 'day') as GroupBy;
  const sort = (get('sort') ?? 'units') as Sort;
  const query: ReportQuery = {
    ...period,
    channel: get('channel'),
    destination: get('destination'),
    ...(report === 'best-sellers' ? { sort, limit: get('limit') } : { groupBy }),
  };
  const data = useApi<unknown>(reportPath(report, query), undefined, readReport);
  const choices = useApi<Choices>(CHOICES);
  const wrong = fieldErrors(data.error);
  return (
    <>
      <PageHead title="Reports">
        <Tabs
          label="Report"
          tabs={[
            { view: undefined, text: 'Profit', drops: ['sort', 'limit'] },
            { view: 'refunds', text: 'Refund rate', drops: ['sort', 'limit'] },
            { view: 'products', text: 'Best sellers', drops: ['groupBy'] },
          ]}
        />
      </PageHead>
      <FilterBar>
        <SelectField
          label="Period"
          value={shortcutOf(period, day)}
          onChange={(name) => name && set({ ...shortcuts(day)[name as Shortcut] })}
          options={[
            ...Object.entries(SHORTCUTS),
            // Only to be read: it is chosen by entering days.
            ...(shortcutOf(period, day) === '' ? [['', 'Own days'] as [string, string]] : []),
          ]}
        />
        <div className="flex items-start gap-3">
          <DateField
            label="From"
            isRequired
            value={period.from}
            error={wrong.get('from')}
            onChange={(from) => set({ from, to: period.to })}
          />
          <DateField
            label="To"
            isRequired
            value={period.to}
            error={wrong.get('to')}
            onChange={(to) => set({ from: period.from, to })}
          />
        </div>
        <SelectField
          label="Channel"
          value={get('channel') ?? ''}
          onChange={(channel) => set({ channel })}
          options={optionsOf(CHANNELS, 'All')}
        />
        <SelectField
          label="Destination"
          value={get('destination') ?? ''}
          onChange={(destination) => set({ destination })}
          options={[
            ['', 'All'],
            ...(choices.data?.destinations ?? []).map(({ id, name }): [string, string] => [id, name]),
          ]}
          error={choices.error && 'The destinations could not be read. Reload the page'}
        />
        {report === 'best-sellers' ? (
          <>
            <SelectField
              label="Best by"
              value={sort}
              onChange={(value) => set({ sort: value })}
              options={Object.entries(SORTS)}
            />
            <SelectField
              label="Show the first"
              value={get('limit') ?? '20'}
              onChange={(limit) => set({ limit })}
              options={Object.entries(LIMITS)}
            />
          </>
        ) : (
          <SelectField
            label="A row for each"
            value={groupBy}
            onChange={(value) => set({ groupBy: value })}
            options={Object.entries(GROUPS)}
          />
        )}
      </FilterBar>
      <Report data={data} atFields={wrong.has('from') || wrong.has('to')}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-3xl text-muted">{EXPLANATION[report]}</p>
          <a
            href={reportPath(report, query, 'csv')}
            download
            className="inline-flex min-h-9 items-center rounded-md border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-800 hover:bg-slate-100 hover:no-underline"
          >
            Download CSV
          </a>
        </div>
        {report === 'profit' && <Profit report={data.data as GroupedReport<ProfitFigures>} />}
        {report === 'refund-rate' && <Refunds report={data.data as GroupedReport<RefundFigures>} />}
        {report === 'best-sellers' && <Sellers report={data.data as BestSellers} sort={sort} />}
      </Report>
    </>
  );
}

const ESTIMATE =
  'Estimated profit uses the usual fee of the channel and what we know now, so it can still change. ' +
  'It becomes final once the marketplace has said what it pays us and nothing of the order is open.';
const EXPLANATION: Record<ReportName, string> = {
  profit: ESTIMATE,
  'refund-rate': 'The part of the eSIMs sold in this period that were refunded, whenever that was.',
  'best-sellers': ESTIMATE,
};

/** Its children read `data.data`, and are only there with it. */
function Report({
  data,
  atFields,
  children,
}: {
  data: ApiData<unknown>;
  /** The filters show what is wrong. */
  atFields: boolean;
  children: ReactNode;
}) {
  if (data.error instanceof ApiError && atFields) return null;
  return <Loaded request={data}>{() => children}</Loaded>;
}

const Nothing = () => <p className="py-8 text-center text-muted">Nothing was sold in this period.</p>;

/** The headings say that it is MYR. */
const myr = formatAmount;

const PROFIT_COLUMNS: ReportColumn<ProfitFigures>[] = [
  { head: 'Orders', cell: ({ orders }) => orders },
  { head: 'eSIMs', cell: ({ unitsSold }) => unitsSold },
  { head: 'Refunded to buyers (MYR)', cell: ({ buyerRefundMyr }) => myr(buyerRefundMyr) },
  { head: 'Earned (MYR)', cell: ({ earnedMyr }) => myr(earnedMyr) },
  { head: 'Cost (MYR)', cell: ({ costMyr }) => myr(costMyr) },
  { head: 'Credit from provider (MYR)', cell: ({ providerCreditMyr }) => myr(providerCreditMyr) },
  { head: 'Final profit (MYR)', cell: ({ finalProfitMyr }) => myr(finalProfitMyr) },
  { head: 'Estimated profit (MYR)', cell: ({ estimatedProfitMyr }) => myr(estimatedProfitMyr) },
  {
    head: 'Profit, final and estimated (MYR)',
    cell: ({ profitMyr }) => <strong>{myr(profitMyr)}</strong>,
  },
];

function Profit({ report: { groupBy, rows, totals } }: { report: GroupedReport<ProfitFigures> }) {
  const bars = rows.map((row) => profitBar(groupBy, row));
  // An order that was cancelled can have cost something, though nothing was sold.
  const isEmpty = rows.every(({ orders, costMyr }) => orders === 0 && /^0\.00$/.test(costMyr));
  return (
    <div className="space-y-4">
      <Panel title={`Profit by ${GROUPS[groupBy].toLowerCase()}`}>
        {isEmpty ? (
          <Nothing />
        ) : groupBy === 'day' ? (
          <ColumnChart
            title="Profit by day"
            series={PROFIT_SERIES}
            bars={bars}
            tickText={(tick) => `MYR ${tickNumber(tick)}`}
          />
        ) : (
          <BarChart title="Profit" series={PROFIT_SERIES} bars={bars} />
        )}
      </Panel>
      {groupBy === 'destination' && (
        <p className="text-muted">
          An order for several destinations counts at each of them, and once in the total.
        </p>
      )}
      <ReportTable
        title="Profit"
        nameHead={GROUPS[groupBy]}
        columns={PROFIT_COLUMNS}
        rows={rows}
        nameOf={(row) => <span className="whitespace-nowrap">{groupName(groupBy, row)}</span>}
        keyOf={({ key }) => key ?? 'unknown'}
        totalName="Total"
        totals={totals}
      />
    </div>
  );
}

const REFUND_COLUMNS: ReportColumn<RefundFigures>[] = [
  { head: 'eSIMs sold', cell: ({ unitsSold }) => unitsSold },
  { head: 'eSIMs refunded', cell: ({ unitsRefunded }) => unitsRefunded },
  { head: 'Refund rate', cell: ({ refundRate }) => <strong>{rateText(refundRate)}</strong> },
  { head: 'Refunded to buyers (MYR)', cell: ({ buyerRefundMyr }) => myr(buyerRefundMyr) },
];

function Refunds({ report: { groupBy, rows, totals } }: { report: GroupedReport<RefundFigures> }) {
  const bars = rows.map((row) => refundBar(groupBy, row));
  return (
    <div className="space-y-4">
      <Panel title={`Refund rate by ${GROUPS[groupBy].toLowerCase()}`}>
        {totals.unitsSold === 0 ? (
          <Nothing />
        ) : totals.unitsRefunded === 0 ? (
          <p className="py-8 text-center text-muted">No eSIM of this period was refunded.</p>
        ) : groupBy === 'day' ? (
          <ColumnChart
            title="Refund rate by day"
            series={REFUND_SERIES}
            bars={bars}
            tickText={(tick) => `${tickNumber(tick)}%`}
          />
        ) : (
          <BarChart title="Refund rate" series={REFUND_SERIES} bars={bars} />
        )}
      </Panel>
      <ReportTable
        title="Refund rate"
        nameHead={GROUPS[groupBy]}
        columns={REFUND_COLUMNS}
        rows={rows}
        nameOf={(row) => <span className="whitespace-nowrap">{groupName(groupBy, row)}</span>}
        keyOf={({ key }) => key ?? 'unknown'}
        totalName="Total"
        totals={totals}
      />
    </div>
  );
}

const SELLER_COLUMNS: ReportColumn<ProductFigures>[] = [
  { head: 'eSIMs sold', cell: ({ unitsSold }) => unitsSold },
  { head: 'eSIMs refunded', cell: ({ unitsRefunded }) => unitsRefunded },
  { head: 'Profit (MYR)', cell: ({ profitMyr }) => <strong>{myr(profitMyr)}</strong> },
  { head: 'Of that estimated (MYR)', cell: ({ estimatedProfitMyr }) => myr(estimatedProfitMyr) },
];

function Sellers({
  report: { rows, unknownProduct, totals },
  sort,
}: {
  report: BestSellers;
  sort: Sort;
}) {
  const all = [...rows, ...(unknownProduct ? [unknownProduct] : [])];
  return (
    <div className="space-y-4">
      <Panel title={`Best sellers by ${sort === 'units' ? 'eSIMs sold' : 'profit'}`}>
        {rows.length === 0 ? (
          <Nothing />
        ) : (
          <BarChart
            title="Best sellers"
            series={UNITS_SERIES}
            bars={rows.map((row) => sellerBar(sort, row))}
          />
        )}
      </Panel>
      <ReportTable
        title="Best sellers"
        nameHead="Product"
        columns={SELLER_COLUMNS}
        rows={all}
        nameOf={({ name, productCode, destination }) => (
          <div className="min-w-48">
            <p className="font-medium">{name}</p>
            <p className="text-xs text-muted wrap-anywhere">
              {[productCode, destination].filter(Boolean).join(' · ')}
            </p>
          </div>
        )}
        keyOf={({ productCode }) => productCode ?? 'unknown'}
        totalName="All products"
        totals={totals}
      />
    </div>
  );
}
