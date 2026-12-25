'use client';

import { useCallback } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { type ApiError, apiFetch } from './api.ts';

export interface ApiData<T> {
  /** Also the last good answer, if reading it again failed. Then there is an `error` too. */
  data: T | undefined;
  error: ApiError | undefined;
  /** Resolves to what it is now, or to nothing if it can't be read. */
  reload: () => Promise<T | undefined>;
}

/**
 * Reads `path` again for whoever uses it. Resolves to nothing if that failed: SWR itself would
 * resolve to what it had before.
 */
export function useReload<T>(path: string): () => Promise<T | undefined> {
  const { mutate, cache } = useSWRConfig();
  return useCallback(async () => {
    const data = await mutate<T>(path);
    return cache.get(path)?.error === undefined ? data : undefined;
  }, [mutate, cache, path]);
}

/**
 * What the API answers for `path`. It is read again when someone comes back to the tab, and every
 * few seconds while `isMoving` says that something is on its way. `read` is for what takes more than
 * one call.
 */
export function useApi<T>(
  path: string,
  isMoving: (data: T) => boolean = () => false,
  read: (path: string) => Promise<T> = apiFetch,
): ApiData<T> {
  const reload = useReload<T>(path);
  const { data, error } = useSWR<T, ApiError>(path, (key: string) => read(key), {
    refreshInterval: (latest) => (latest && isMoving(latest) ? 4000 : 0),
    // Whoever reads the error has a button for it.
    shouldRetryOnError: false,
  });
  return { data, error, reload };
}
