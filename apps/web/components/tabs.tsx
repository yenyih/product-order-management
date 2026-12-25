'use client';

import { useFilters } from '@/lib/use-filters';
import { FilterLink } from './filter-link';

export interface Tab {
  /** What `view` is in the page's address. Undefined for the first one. */
  view: string | undefined;
  text: string;
  /** Filters that make no sense there. */
  drops?: string[];
}

/** Parts of one page, side by side. The filters stay. */
export function Tabs({ label, tabs }: { label: string; tabs: Tab[] }) {
  const { get } = useFilters();
  return (
    <nav aria-label={label} className="flex rounded-md border border-slate-300 bg-white p-0.5">
      {tabs.map(({ view, text, drops = [] }) => {
        const isHere = get('view') === view;
        return (
          <FilterLink
            key={text}
            changes={{
              ...Object.fromEntries(drops.map((name) => [name, undefined])),
              view,
              cursor: undefined,
            }}
            isHere={isHere}
            className={`rounded px-3 py-1 font-medium hover:no-underline ${
              isHere ? 'bg-accent text-white' : 'text-slate-700 hover:bg-slate-100'
            }`}
          >
            {text}
          </FilterLink>
        );
      })}
    </nav>
  );
}
