'use client';

import Link from 'next/link';
import { type Column, DataTable } from '@/components/data-table';
import { SelectField } from '@/components/field';
import { FilterBar } from '@/components/filter-bar';
import { PageHead } from '@/components/panel';
import { Money, StatusBadge, Time } from '@/components/values';
import type { Page } from '@/lib/api';
import { channelName, CHANNELS, fieldErrors, optionsOf, REFUND_STATUS } from '@/lib/codes';
import { type RefundRow, refundsPath } from '@/lib/endpoints/refunds';
import { useApi } from '@/lib/use-api';
import { useFilters } from '@/lib/use-filters';

const COLUMNS: Column<RefundRow>[] = [
  {
    head: 'Refund of order',
    cell: ({ id, orderNumber }) => (
      <Link href={`/refunds/${id}`} className="font-medium">
        {orderNumber}
      </Link>
    ),
  },
  { head: 'Status', cell: ({ status }) => <StatusBadge labels={REFUND_STATUS} status={status} /> },
  {
    head: 'What is missing',
    cell: ({ status, needsUnit, waitsForCredit }) => (
      <ul className="min-w-40">
        {needsUnit && <li>Which eSIM it is about</li>}
        {status === 'REQUESTED' && !needsUnit && <li>A decision</li>}
        {status === 'APPROVED' && <li>The payment to the buyer</li>}
        {waitsForCredit && <li>The provider’s credit</li>}
      </ul>
    ),
  },
  { head: 'Channel', cell: ({ channel }) => channelName(channel) },
  { head: 'Requested (MYT)', cell: ({ requestedAt }) => <Time value={requestedAt} bare /> },
  { head: 'eSIMs', cell: ({ units }) => units, isNumber: true },
  {
    head: 'Buyer gets',
    cell: ({ buyerRefundMyr }) =>
      buyerRefundMyr === null ? (
        <span className="whitespace-nowrap text-muted">Not decided</span>
      ) : (
        <Money value={buyerRefundMyr} currency="MYR" />
      ),
    isNumber: true,
  },
];

/** Starts with what the person can do something about. */
export function RefundList() {
  const { get, set, hrefWith, go } = useFilters();
  const showsAll = get('view') === 'all';
  const orderNumber = get('orderNumber') ?? '';
  const refunds = useApi<Page<RefundRow>>(
    refundsPath({
      needsMe: showsAll ? undefined : 'true',
      status: get('status'),
      channel: get('channel'),
      orderNumber,
      cursor: get('cursor'),
    }),
  );
  const allHref = hrefWith({ view: 'all', cursor: undefined });
  const isNarrowed = !!(orderNumber || get('status') || get('channel'));
  return (
    <>
      <PageHead title="Refunds">
        <nav
          aria-label="Which refunds"
          className="flex rounded-md border border-slate-300 bg-white p-0.5"
        >
          <Tab
            href={hrefWith({ view: undefined, cursor: undefined })}
            isHere={!showsAll}
            onGo={go}
          >
            Needs me
          </Tab>
          <Tab href={allHref} isHere={showsAll} onGo={go}>
            All
          </Tab>
        </nav>
      </PageHead>
      <FilterBar
        search={{
          label: 'Full order number',
          value: orderNumber,
          onSearch: (text) => set({ orderNumber: text }),
          error: fieldErrors(refunds.error).get('orderNumber'),
        }}
      >
        <SelectField
          label="Channel"
          value={get('channel') ?? ''}
          onChange={(channel) => set({ channel })}
          options={optionsOf(CHANNELS, 'All')}
        />
        <SelectField
          label="Status"
          value={get('status') ?? ''}
          onChange={(status) => set({ status })}
          options={optionsOf(REFUND_STATUS, 'All')}
        />
      </FilterBar>
      <DataTable
        title={showsAll ? 'All refunds' : 'Refunds that need you'}
        columns={COLUMNS}
        page={refunds}
        atFields={['orderNumber']}
        empty={
          showsAll ? (
            isNarrowed ? (
              'No refund fits these filters. The order number has to be complete.'
            ) : (
              'No refunds yet.'
            )
          ) : (
            <>
              {isNarrowed ? 'None of these refunds needs you.' : 'No refund needs you right now.'}{' '}
              <Link href={allHref}>See all refunds</Link>
            </>
          )
        }
      />
    </>
  );
}

/** A link, which goes through `useFilters` when it is followed in this tab. */
function Tab({
  href,
  isHere,
  onGo,
  children,
}: {
  href: string;
  isHere: boolean;
  onGo: (href: string) => void;
  children: string;
}) {
  return (
    <Link
      href={href}
      onNavigate={(event) => {
        event.preventDefault();
        onGo(href);
      }}
      aria-current={isHere ? 'page' : undefined}
      className={`rounded px-3 py-1 font-medium hover:no-underline ${
        isHere ? 'bg-accent text-white' : 'text-slate-700 hover:bg-slate-100'
      }`}
    >
      {children}
    </Link>
  );
}
