'use client';

import type { ReactNode } from 'react';
import type { ApiData } from '@/lib/use-api';
import { Loading } from './data-table';
import { ErrorNote } from './error-note';

/** The page of one thing: waits for it, and says so if it can't be read. */
export function Loaded<T>({
  request: { data, error, reload },
  children,
}: {
  request: ApiData<T>;
  children: (data: T) => ReactNode;
}) {
  return (
    <>
      {error && (
        <div className="mb-4">
          <ErrorNote error={error} onReload={reload} />
        </div>
      )}
      {data === undefined ? !error && <Loading /> : children(data)}
    </>
  );
}
