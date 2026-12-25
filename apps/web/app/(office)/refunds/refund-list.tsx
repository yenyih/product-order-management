'use client';

import Link from 'next/link';
import { type Column, DataTable } from '@/components/data-table';
import { SelectField } from '@/components/field';
import { FilterBar } from '@/components/filter-bar';
import { FilterLink } from '@/components/filter-link';
import { PageHead } from '@/components/panel';
import { Tabs } from '@/components/tabs';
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
  const { get, set } = useFilters();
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
  const isNarrowed = !!(orderNumber || get('status') || get('channel'));
  return (
    <>
      <PageHead title="Refunds">
        <Tabs
          label="Which refunds"
          tabs={[
            { view: undefined, text: 'Needs me' },
            { view: 'all', text: 'All' },
          ]}
        />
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
              <FilterLink changes={{ view: 'all', cursor: undefined }}>See all refunds</FilterLink>
            </>
          )
        }
      />
    </>
  );
}
