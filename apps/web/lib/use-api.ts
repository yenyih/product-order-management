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

const LOOK_EVERY_MS = 50;

/** Longer than apiFetch waits for an answer. */
const GIVE_UP_AFTER_MS = 35_000;

/**
 * Resolves to whether the reading has ended. SWR never says so if its answer came when a newer one
 * was wanted and nothing on the page used the path any more, so this doesn't wait for ever.
 */
export async function untilRead(
  isReading: () => boolean | undefined,
  giveUpAt = Date.now() + GIVE_UP_AFTER_MS,
): Promise<boolean> {
  if (!isReading()) return true;
  if (Date.now() >= giveUpAt) return false;
  await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
  return untilRead(isReading, giveUpAt);
}

/**
 * Reads `path` again for whoever uses it. Resolves to nothing if that failed: SWR itself would
 * resolve to what it had before. If another reading was started meanwhile, SWR drops the answer to
 * this one, so then it is that one that is waited for.
 */
export function useReload<T>(path: string): () => Promise<T | undefined> {
  const { mutate, cache } = useSWRConfig();
  return useCallback(async () => {
    await mutate<T>(path);
    if (!(await untilRead(() => cache.get(path)?.isValidating))) return undefined;
    const now = cache.get(path);
    return now?.error === undefined ? (now?.data as T | undefined) : undefined;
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
