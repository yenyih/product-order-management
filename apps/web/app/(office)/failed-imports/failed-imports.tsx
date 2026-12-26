'use client';

import { ActionArea, ActionDialog, useActions } from '@/components/actions';
import { Button } from '@/components/button';
import { type Column, DataTable } from '@/components/data-table';
import { PageHead } from '@/components/panel';
import { Time } from '@/components/values';
import type { Page } from '@/lib/api';
import { channelName, FETCH_KIND } from '@/lib/codes';
import { type FailedFetch, fetchesPath, retryFetch } from '@/lib/endpoints/fetches';
import { useCan } from '@/lib/permissions';
import { useApi } from '@/lib/use-api';
import { useFilters } from '@/lib/use-filters';

const COLUMNS: Column<FailedFetch>[] = [
  { head: 'What', cell: ({ kind }) => FETCH_KIND[kind] ?? kind },
  {
    head: 'Number',
    cell: ({ externalId }) => <span className="font-medium">{externalId}</span>,
  },
  { head: 'Channel', cell: ({ channel }) => channelName(channel) },
  {
    head: 'First tried (MYT)',
    cell: ({ firstTriedAt }) => firstTriedAt && <Time value={firstTriedAt} bare />,
  },
  { head: 'Tries', cell: ({ attempts }) => attempts, isNumber: true },
  {
    head: 'Last problem',
    cell: ({ lastError }) => <span className="wrap-anywhere">{lastError}</span>,
  },
];

const RETRY: Column<FailedFetch> = { head: 'Action', cell: (row) => <Retry failed={row} /> };

export function FailedImports() {
  const { get } = useFilters();
  const canRetry = useCan('orders.manage');
  const fetches = useApi<Page<FailedFetch>>(fetchesPath({ cursor: get('cursor') }));
  return (
    <ActionArea reload={fetches.reload}>
      <PageHead title="Failed imports" />
      <p className="mb-4 max-w-2xl text-muted">
        Orders and refunds that we could not read from a marketplace for 24 hours, so they are
        missing here. Check in the marketplace that they exist, then try again.
      </p>
      <DataTable
        title="Failed imports"
        columns={canRetry ? [...COLUMNS, RETRY] : COLUMNS}
        page={fetches}
        empty="Everything the marketplaces told us about has been read."
      />
    </ActionArea>
  );
}

function Retry({ failed: { id, kind, externalId, channel } }: { failed: FailedFetch }) {
  const { open } = useActions();
  const what = `${(FETCH_KIND[kind] ?? kind).toLowerCase()} ${externalId}`;
  const dialog = (
    <ActionDialog
      title={`Read ${what} again?`}
      submit="Try again"
      onSubmit={async () => {
        await retryFetch(id);
        return `We are reading ${what} from ${channelName(channel)} again. If it fails for another 24 hours, it comes back here.`;
      }}
    >
      <p>We ask {channelName(channel)} for it again, for up to 24 hours.</p>
    </ActionDialog>
  );
  return <Button onClick={() => open(dialog)}>Try again</Button>;
}
