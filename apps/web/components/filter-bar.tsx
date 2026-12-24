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
  search?: Search;
  children: ReactNode;
}) {
  const { clear, isFiltered } = useFilters();
  return (
    // By their tops, so that what is wrong under one does not move the others.
    <div className="mb-4 flex flex-wrap items-start gap-3">
      {search && <SearchBox {...search} />}
      {children}
      {isFiltered && (
        <div className="mt-6">
          <Button onClick={clear}>Clear filters</Button>
        </div>
      )}
    </div>
  );
}

interface Search {
  label: string;
  value: string;
  onSearch: (text: string) => void;
  /** What the API found wrong with what was searched. */
  error?: string;
}

function SearchBox({ label, value, onSearch, error }: Search) {
  const [text, setText] = useState(value);
  // Follows the address, as after "back" or "Clear filters", and stays the same box.
  const [followed, setFollowed] = useState(value);
  if (value !== followed) {
    setFollowed(value);
    setText(value);
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSearch(text.trim());
  };
  return (
    <form method="post" role="search" onSubmit={submit} className="flex items-start gap-2">
      <div className="w-60">
        <TextField label={label} type="search" value={text} onChange={setText} error={error} />
      </div>
      {/* Level with the input, also when there is something under it. */}
      <div className="mt-6">
        <Button type="submit">Search</Button>
      </div>
    </form>
  );
}
