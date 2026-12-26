'use client';

import Link from 'next/link';
import { type ReactNode, useState } from 'react';
import { ColumnChart } from '@/components/chart';
import { Loaded } from '@/components/loaded';
import { PageHead, Panel } from '@/components/panel';
import { Money } from '@/components/values';
import {
  type GroupedReport,
  type ProfitFigures,
  readReport,
  type RefundFigures,
  reportPath,
} from '@/lib/endpoints/reports';
import { type Waiting, WAITING } from '@/lib/endpoints/waiting';
import { dayText, shortcuts, today } from '@/lib/periods';
import { useCan } from '@/lib/permissions';
import { PROFIT_SERIES, profitBar, rateText, tickNumber } from '@/lib/report-texts';
import { useApi } from '@/lib/use-api';
import { waitingFor } from '@/lib/waiting';

/** The start page: what waits for whoever looks, and for those who may see it how we are doing. */
export function Dashboard() {
  return (
    <>
      <PageHead title="Dashboard" />
      <div className="space-y-4">
        <WhatWaits />
        {useCan('profit.view') && <LastDays />}
      </div>
    </>
  );
}

function WhatWaits() {
  const waiting = useApi<Waiting>(WAITING);
  return (
    <Panel title="Waiting for someone">
      <Loaded request={waiting}>
        {(data) => {
          const lines = waitingFor(data);
          if (lines.length === 0) return <p className="text-muted">Nothing. Everything is done.</p>;
          return (
            <ul className="divide-y divide-line">
              {lines.map(({ number, text, href }) => (
                <li key={href}>
                  <Link href={href} className="flex items-baseline gap-3 py-2">
                    <strong className="min-w-10 text-right text-base">{number}</strong>
                    <span>{text}</span>
                  </Link>
                </li>
              ))}
            </ul>
          );
        }}
      </Loaded>
    </Panel>
  );
}

function LastDays() {
  // The same day as long as the page is open, as in the reports.
  const [period] = useState(() => shortcuts(today()).LAST_30_DAYS);
  const profit = useApi<GroupedReport<ProfitFigures>>(
    reportPath('profit', { ...period, groupBy: 'day' }),
    undefined,
    readReport,
  );
  const refunds = useApi<GroupedReport<RefundFigures>>(
    reportPath('refund-rate', { ...period, groupBy: 'channel' }),
    undefined,
    readReport,
  );
  return (
    <Panel
      title="The last 30 days"
      aside={
        <span className="text-muted">
          {dayText(period.from)} to {dayText(period.to)}
        </span>
      }
    >
      <Loaded request={profit}>
        {({ totals, rows }) => (
          <div className="space-y-4">
            <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Tile name="Final profit">
                <Money value={totals.finalProfitMyr} currency="MYR" />
              </Tile>
              <Tile name="Estimated profit" note="It can still change">
                <Money value={totals.estimatedProfitMyr} currency="MYR" />
              </Tile>
              <Tile name="Orders">{totals.orders}</Tile>
              <Tile
                name="Refund rate"
                note={
                  refunds.data &&
                  `${refunds.data.totals.unitsRefunded} of ${refunds.data.totals.unitsSold} eSIMs`
                }
              >
                {refunds.data
                  ? rateText(refunds.data.totals.refundRate)
                  : refunds.error
                    ? 'Not read'
                    : '…'}
              </Tile>
            </dl>
            <h3 className="font-semibold">Profit by day</h3>
            {totals.orders === 0 ? (
              <p className="py-6 text-center text-muted">Nothing was sold in this period.</p>
            ) : (
              <ColumnChart
                title="Profit by day"
                series={PROFIT_SERIES}
                bars={rows.map((row) => profitBar('day', row))}
                tickText={(tick) => `MYR ${tickNumber(tick)}`}
              />
            )}
            <p>
              <Link href="/reports">Open the report</Link>, which has a table with every figure.
            </p>
          </div>
        )}
      </Loaded>
    </Panel>
  );
}

function Tile({ name, note, children }: { name: string; note?: string; children: ReactNode }) {
  return (
    <div className="rounded-md border border-line p-3">
      <dt className="text-xs text-muted">{name}</dt>
      <dd className="mt-1 text-lg font-semibold sm:text-xl [&_*]:!whitespace-normal">
        {children}
        {note && <span className="block text-xs font-normal text-muted">{note}</span>}
      </dd>
    </div>
  );
}
