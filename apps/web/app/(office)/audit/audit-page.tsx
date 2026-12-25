'use client';

import Link from 'next/link';
import { type Column, DataTable } from '@/components/data-table';
import { DateField } from '@/components/date-field';
import { SelectField } from '@/components/field';
import { FilterBar } from '@/components/filter-bar';
import { Note, PageHead } from '@/components/panel';
import { Time } from '@/components/values';
import type { Page } from '@/lib/api';
import { actionText, changesOf, ENTITIES } from '@/lib/audit-texts';
import { channelName, CHANNELS, optionsOf } from '@/lib/codes';
import { type AuditEntry, auditPath } from '@/lib/endpoints/audit';
import { type Choices, CHOICES } from '@/lib/endpoints/listings';
import { type User, usersPath } from '@/lib/endpoints/users';
import { startOfDay } from '@/lib/format';
import { useCan } from '@/lib/permissions';
import { useApi } from '@/lib/use-api';
import { useFilters } from '@/lib/use-filters';

export function AuditPage() {
  if (!useCan('audit.view')) {
    return (
      <>
        <PageHead title="Audit log" />
        <Note>Only admins see the audit log.</Note>
      </>
    );
  }
  return <AuditList />;
}

function AuditList() {
  const { get, set, isFiltered } = useFilters();
  const entries = useApi<Page<AuditEntry>>(
    auditPath({
      entity: get('entity'),
      entityId: get('entityId'),
      actorId: get('actorId'),
      from: startOfDay(get('from')),
      // The day itself counts too.
      to: startOfDay(get('to'), 1),
      cursor: get('cursor'),
    }),
  );
  const users = useApi<Page<User>>(usersPath({ limit: '100' }));
  const choices = useApi<Choices>(CHOICES);
  const names = new Map(choices.data?.destinations.map(({ id, name }) => [id, name]));
  const columns: Column<AuditEntry>[] = [
    { head: 'When (MYT)', cell: ({ createdAt }) => <Time value={createdAt} bare /> },
    {
      head: 'Who',
      cell: ({ actor }) => actor?.name ?? <span className="text-muted">System</span>,
    },
    {
      head: 'What',
      cell: (entry) => (
        <div className="min-w-48">
          <p className="font-medium">{actionText(entry.action)}</p>
          <About entry={entry} />
        </div>
      ),
    },
    { head: 'Before and after', cell: (entry) => <Changes entry={entry} names={names} /> },
  ];
  return (
    <>
      <PageHead title="Audit log" />
      <FilterBar>
        <SelectField
          label="About"
          value={get('entity') ?? ''}
          // One thing is of one kind.
          onChange={(entity) => set({ entity, entityId: undefined })}
          options={optionsOf(ENTITIES, 'Anything')}
        />
        <div className="w-52">
          <SelectField
            label="Who"
            value={get('actorId') ?? ''}
            onChange={(actorId) => set({ actorId })}
            options={[
              ['', 'Anyone'],
              ...(users.data?.items ?? []).map(({ id, name }): [string, string] => [id, name]),
            ]}
            hint={
              // The API filters by a user, and gives 100 of them at most.
              (users.data?.nextCursor ? 'Only the 100 newest users are listed. ' : '') +
              'What the system did can’t be picked here.'
            }
            error={users.error && 'The users could not be read. Reload the page'}
          />
        </div>
        <div className="flex items-start gap-3">
          <DateField label="From" value={get('from') ?? ''} onChange={(from) => set({ from })} />
          <DateField label="To" value={get('to') ?? ''} onChange={(to) => set({ to })} />
        </div>
      </FilterBar>
      {get('entityId') && (
        <p className="mb-3">
          Only what was done to one {(ENTITIES[get('entity') ?? ''] ?? 'thing').toLowerCase()}
          {entries.data?.items[0]?.about && `: ${entries.data.items[0].about}`}.
        </p>
      )}
      <DataTable
        title="Audit log"
        columns={columns}
        page={entries}
        empty={isFiltered ? 'Nothing fits these filters.' : 'Nothing was done yet.'}
      />
    </>
  );
}

/** Where to find what it is about. */
const PAGES: Record<string, (entry: AuditEntry) => string> = {
  Order: ({ entityId }) => `/orders/${entityId}`,
  Listing: ({ entityId }) => `/listings/${entityId}`,
  ProviderProduct: ({ about }) => `/catalogue?search=${encodeURIComponent(about ?? '')}`,
};

function About({ entry }: { entry: AuditEntry }) {
  const { entity, entityId, about } = entry;
  const kind = ENTITIES[entity] ?? entity;
  // The id of a channel is its code.
  const name = about ?? (Object.hasOwn(CHANNELS, entityId) ? channelName(entityId) : null);
  const page = about && PAGES[entity]?.(entry);
  return (
    <p className="text-xs wrap-anywhere">
      {kind}
      {name && ': '}
      {page ? <Link href={page}>{name}</Link> : name}
    </p>
  );
}

function Changes({
  entry: { before, after },
  names,
}: {
  entry: AuditEntry;
  names: ReadonlyMap<string, string>;
}) {
  const changes = changesOf(before, after, names);
  return (
    <dl className="min-w-60 space-y-0.5">
      {changes.map(({ label, before: old, after: now }) => (
        <div key={label} className="wrap-anywhere">
          <dt className="inline text-muted">{label}: </dt>
          <dd className="inline">
            {old !== undefined && now !== undefined ? `${old} → ${now}` : (now ?? `${old} before`)}
          </dd>
        </div>
      ))}
    </dl>
  );
}
