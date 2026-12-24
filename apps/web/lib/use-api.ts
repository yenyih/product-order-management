'use client';

import useSWR from 'swr';
import { type ApiError, apiFetch } from './api.ts';

export interface ApiData<T> {
  /** Also the last good answer, if reading it again failed. Then there is an `error` too. */
  data: T | undefined;
  error: ApiError | undefined;
  /** Resolves to what it is now, or to nothing if it can't be read. */
  reload: () => Promise<unknown>;
}

/**
 * What the API answers for `path`. It is read again when someone comes back to the tab, and every
 * few seconds while `isMoving` says that something is on its way.
 */
export function useApi<T>(path: string, isMoving: (data: T) => boolean = () => false): ApiData<T> {
  const { data, error, mutate } = useSWR<T, ApiError>(path, (key: string) => apiFetch<T>(key), {
    refreshInterval: (latest) => (latest && isMoving(latest) ? 4000 : 0),
    // Whoever reads the error has a button for it.
    shouldRetryOnError: false,
  });
  return { data, error, reload: () => mutate() };
}
