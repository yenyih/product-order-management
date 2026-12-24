'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import type { Page } from '@/lib/api';
import type { ApiData } from '@/lib/use-api';
import { useFilters } from '@/lib/use-filters';
import { ErrorNote } from './error-note';

export interface Column<T> {
  head: string;
  cell: (row: T) => ReactNode;
  /** For amounts and counts. */
  isNumber?: boolean;
}

/** One page of a list of the API, with its loading, empty and error states, and the way on. */
export function DataTable<T extends { id: string }>({
  title,
  columns,
  page: { data, error, reload },
  empty,
  atFields,
}: {
  /** What the table is, for screen readers. */
  title: string;
  columns: Column<T>[];
  page: ApiData<Page<T>>;
  /** Shown when there are no rows. */
  empty: ReactNode;
  /** Parts of an error that a filter above shows. */
  atFields?: readonly string[];
}) {
  const { get, hrefWith } = useFilters();
  const rows = data?.items;
  const nextCursor = data?.nextCursor;
  return (
    <div className="space-y-3">
      {error && <ErrorNote error={error} onReload={reload} atFields={atFields} />}
      {!data && !error && <Loading />}
      {rows?.length === 0 && (
        <div className="rounded-lg border border-line bg-white px-4 py-10 text-center text-muted">
          {empty}
        </div>
      )}
      {rows && rows.length > 0 && (
        <ScrollArea title={title}>
          <table className="w-full text-left">
            <caption className="sr-only">{title}</caption>
            <thead className="border-b border-line bg-slate-50 text-xs text-muted">
              <tr>
                {columns.map(({ head, isNumber }) => (
                  <th
                    key={head}
                    scope="col"
                    className={`px-3 py-2 font-medium whitespace-nowrap ${isNumber ? 'text-right' : ''}`}
                  >
                    {head}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((row) => (
                <tr key={row.id} className="align-top hover:bg-slate-50">
                  {columns.map(({ head, cell, isNumber }) => (
                    <td key={head} className={`px-3 py-2 ${isNumber ? 'text-right' : ''}`}>
                      {cell(row)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollArea>
      )}
      {(get('cursor') || nextCursor) && (
        <nav aria-label="Pages" className="flex justify-between">
          {get('cursor') ? (
            <Link href={hrefWith({ cursor: undefined })}>First page</Link>
          ) : (
            <span />
          )}
          {nextCursor && <Link href={hrefWith({ cursor: nextCursor })}>Next page</Link>}
        </nav>
      )}
    </div>
  );
}

/** Wide content scrolls in here, by keyboard too, and the page stays as wide as the screen. */
export function ScrollArea({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div
      role="region"
      aria-label={title}
      tabIndex={0}
      className="overflow-x-auto rounded-lg border border-line bg-white"
    >
      {children}
    </div>
  );
}

export const Loading = () => (
  <p
    role="status"
    className="rounded-lg border border-line bg-white px-4 py-10 text-center text-muted"
  >
    Loading…
  </p>
);
