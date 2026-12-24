'use client';

import Link from 'next/link';
import { type Column, DataTable } from '@/components/data-table';
import { DateField } from '@/components/date-field';
import { SelectField } from '@/components/field';
import { FilterBar } from '@/components/filter-bar';
import { PageHead } from '@/components/panel';
import { Money, StatusBadge, Time } from '@/components/values';
import type { Page } from '@/lib/api';
import {
  ATTENTION,
  attentionTitle,
  channelName,
  CHANNELS,
  fieldErrors,
  optionsOf,
  ORDER_STATUS,
} from '@/lib/codes';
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
          <li key={code}>{attentionTitle(code, attention)}</li>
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
  const wrong = fieldErrors(orders.error);
  return (
    <>
      <PageHead title="Orders" />
      <FilterBar
        search={{
          label: 'Full order number or email',
          value: search,
          onSearch: (text) => set({ search: text }),
          error: wrong.get('buyerEmail') ?? wrong.get('orderNumber'),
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
          options={optionsOf(ORDER_STATUS, 'All')}
        />
        <div className="w-60">
          <SelectField
            label="What to do"
            value={get('attention') ?? ''}
            onChange={(attention) => set({ attention })}
            options={optionsOf(ATTENTION, 'Anything')}
          />
        </div>
        <div className="flex items-start gap-3">
          <DateField label="From" value={get('from') ?? ''} onChange={(from) => set({ from })} />
          <DateField label="To" value={get('to') ?? ''} onChange={(to) => set({ to })} />
        </div>
      </FilterBar>
      <DataTable
        title="Orders"
        columns={COLUMNS}
        page={orders}
        atFields={['buyerEmail', 'orderNumber']}
        empty={
          isFiltered
            ? 'No order fits these filters. Order numbers and emails have to be complete.'
            : 'No orders yet. They appear here as soon as a buyer places one.'
        }
      />
    </>
  );
}
