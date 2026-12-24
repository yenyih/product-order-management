'use client';

import { type FormEvent, type ReactNode, useState } from 'react';
import { useFilters } from '@/lib/use-filters';
import { Button } from './button';
import { TextField } from './field';

/** The filters above a list. Those inside work at once; what is typed waits for "Search". */
export function FilterBar({
  search,
  children,
}: {
  search?: { label: string; value: string; onSearch: (text: string) => void };
  children: ReactNode;
}) {
  const { clear, isFiltered } = useFilters();
  return (
    <div className="mb-4 flex flex-wrap items-end gap-3">
      {/* Starts again with the address, as after "back" or "Clear filters". */}
      {search && <SearchBox key={search.value} {...search} />}
      {children}
      {isFiltered && <Button onClick={clear}>Clear filters</Button>}
    </div>
  );
}

function SearchBox({
  label,
  value,
  onSearch,
}: {
  label: string;
  value: string;
  onSearch: (text: string) => void;
}) {
  const [text, setText] = useState(value);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSearch(text.trim());
  };
  return (
    <form method="post" role="search" onSubmit={submit} className="flex items-end gap-2">
      <div className="w-60">
        <TextField label={label} type="search" value={text} onChange={setText} />
      </div>
      <Button type="submit">Search</Button>
    </form>
  );
}
