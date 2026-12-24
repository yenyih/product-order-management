'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';

/** The filters of a list, kept in the page's address: so "back" works, and links can be shared. */
export function useFilters() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const hrefWith = (changes: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries(changes)) {
      if (value) next.set(name, value);
      else next.delete(name);
    }
    return next.size > 0 ? `${pathname}?${next}` : pathname;
  };
  return {
    get: (name: string) => params.get(name) ?? undefined,
    hrefWith,
    /** A cursor only fits the filters it came with, so the list starts again. */
    set: (changes: Record<string, string | undefined>) =>
      router.push(hrefWith({ ...changes, cursor: undefined })),
    clear: () => router.push(pathname),
    isFiltered: [...params.keys()].some((name) => name !== 'cursor'),
  };
}
