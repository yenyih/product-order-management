'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { useFilters } from '@/lib/use-filters';

/**
 * A link to the same list with `changes` to its address, such as a tab or the next page. Followed in
 * this tab it goes through `useFilters`, so that a filter changed right after it builds on it.
 */
export function FilterLink({
  changes,
  isHere = false,
  className,
  children,
}: {
  changes: Record<string, string | undefined>;
  /** It is what the list shows now. */
  isHere?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const { hrefWith, go } = useFilters();
  const href = hrefWith(changes);
  return (
    <Link
      href={href}
      // Only for a plain click or Enter in this tab.
      onNavigate={(event) => {
        event.preventDefault();
        go(href);
      }}
      aria-current={isHere ? 'page' : undefined}
      className={className}
    >
      {children}
    </Link>
  );
}
