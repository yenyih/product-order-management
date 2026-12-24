'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { askFor, asked, onAsked, seeAddress } from './asked-address';

/** In the address, but not filters: the page of a list, and the tab. */
const NOT_FILTERS = ['cursor', 'view'];

/**
 * The filters of a list, kept in the page's address: so "back" works, and links can be shared. The
 * address takes a moment to follow a change, so until it has, what was last asked for counts: a
 * second change builds on the first.
 */
export function useFilters() {
  const router = useRouter();
  const pathname = usePathname();
  const shown = useSearchParams().toString();
  const pending = useSyncExternalStore(onAsked, asked, () => null);
  useEffect(() => seeAddress(pathname, shown), [pathname, shown]);
  const params = new URLSearchParams(pending?.pathname === pathname ? pending.search : shown);
  const hrefOf = (search: URLSearchParams) =>
    search.size > 0 ? `${pathname}?${search}` : pathname;
  const hrefWith = (changes: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries(changes)) {
      if (value) next.set(name, value);
      else next.delete(name);
    }
    return hrefOf(next);
  };
  const go = useCallback(
    (href: string) => {
      askFor(href);
      router.push(href);
    },
    [router],
  );
  return {
    get: (name: string) => params.get(name) ?? undefined,
    hrefWith,
    /** For a link to `hrefWith`: its `onNavigate` has to come here, so that later changes count it. */
    go,
    /** A cursor only fits the filters it came with, so the list starts again. */
    set: (changes: Record<string, string | undefined>) =>
      go(hrefWith({ ...changes, cursor: undefined })),
    /** Stays on the tab. */
    clear: () => {
      const view = params.get('view');
      go(hrefOf(new URLSearchParams(view ? { view } : {})));
    },
    isFiltered: [...params.keys()].some((name) => !NOT_FILTERS.includes(name)),
  };
}
