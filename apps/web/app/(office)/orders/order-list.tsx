'use client';

import Link from 'next/link';
import { type Column, DataTable } from '@/components/data-table';
import { SelectField, TextField } from '@/components/field';
import { FilterBar } from '@/components/filter-bar';
import { PageHead } from '@/components/panel';
import { Money, StatusBadge, Time } from '@/components/values';
import type { Page } from '@/lib/api';
import { ATTENTION, attentionTitle, channelName, CHANNELS, ORDER_STATUS } from '@/lib/codes';
import { type OrderRow, ordersPath } from '@/lib/endpoints/orders';
import { startOfDay } from '@/lib/format';
import { useApi } from '@/lib/use-api';
import { useFilters } from '@/lib/use-filters';

const COLUMNS: Column<OrderRow>[] = [
  {
    head: 'Order',
    cell: ({ id, orderNumber }) => (
      <Link href={`/orders/${id}`} className="font-medium">
        {orderNumber}
      </Link>
    ),
  },
  { head: 'Status', cell: ({ status }) => <StatusBadge labels={ORDER_STATUS} status={status} /> },
  {
    head: 'What to do',
    cell: ({ attention }) => (
      <ul className="min-w-56 space-y-0.5">
        {attention.map((code) => (
          <li key={code}>{attentionTitle(code)}</li>
        ))}
      </ul>
    ),
  },
  { head: 'Channel', cell: ({ channel }) => channelName(channel) },
  { head: 'Ordered (MYT)', cell: ({ orderedAt }) => <Time value={orderedAt} bare /> },
  {
    head: 'Buyer',
    cell: ({ buyerName }) => buyerName ?? <span className="text-muted">Not given</span>,
  },
  {
    head: 'Total',
    cell: ({ grossMyr }) => <Money value={grossMyr} currency="MYR" />,
    isNumber: true,
  },
];

export function OrderList() {
  const { get, set, isFiltered } = useFilters();
  const search = get('search') ?? '';
  const orders = useApi<Page<OrderRow>>(
    ordersPath({
      channel: get('channel'),
      status: get('status'),
      attention: get('attention'),
      from: startOfDay(get('from')),
      // The day itself counts too.
      to: startOfDay(get('to'), 1),
      // Order numbers have no "@".
      ...(search.includes('@') ? { buyerEmail: search } : { orderNumber: search }),
      cursor: get('cursor'),
    }),
  );
  return (
    <>
      <PageHead title="Orders" />
      <FilterBar
        search={{
          label: 'Full order number or email',
          value: search,
          onSearch: (text) => set({ search: text }),
        }}
      >
        <SelectField
          label="Channel"
          value={get('channel') ?? ''}
          onChange={(channel) => set({ channel })}
          options={[['', 'All'], ...Object.entries(CHANNELS)]}
        />
        <SelectField
          label="Status"
          value={get('status') ?? ''}
          onChange={(status) => set({ status })}
          options={[
            ['', 'All'],
            ...Object.entries(ORDER_STATUS).map(([code, [text]]): [string, string] => [code, text]),
          ]}
        />
        <div className="w-60">
          <SelectField
            label="What to do"
            value={get('attention') ?? ''}
            onChange={(attention) => set({ attention })}
            options={[['', 'Anything'], ...Object.entries(ATTENTION)]}
          />
        </div>
        <div className="flex gap-3">
          <TextField
            label="From"
            type="date"
            value={get('from') ?? ''}
            onChange={(from) => set({ from })}
          />
          <TextField
            label="To"
            type="date"
            value={get('to') ?? ''}
            onChange={(to) => set({ to })}
          />
        </div>
      </FilterBar>
      <DataTable
        title="Orders"
        columns={COLUMNS}
        page={orders}
        empty={
          isFiltered
            ? 'No order fits these filters. Order numbers and emails have to be complete.'
            : 'No orders yet. They appear here as soon as a buyer places one.'
        }
      />
    </>
  );
}
