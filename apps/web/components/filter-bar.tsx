'use client';

import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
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
  // How often they were cleared. Each time they start anew, which also drops what was only typed.
  const [cleared, setCleared] = useState(0);
  const bar = useRef<HTMLDivElement>(null);
  // The button that was pressed goes away, so the focus goes to the first filter.
  useEffect(() => {
    if (cleared > 0) bar.current!.querySelector<HTMLElement>('input, select')?.focus();
  }, [cleared]);
  return (
    // By their tops, so that what is wrong under one does not move the others.
    <div ref={bar} className="mb-4 flex flex-wrap items-start gap-3">
      <div key={cleared} className="contents">
        {search && <SearchBox {...search} />}
        {children}
      </div>
      {isFiltered && (
        <div className="mt-6">
          <Button
            // Pressing it must not leave a date field first, which would apply what is to go.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              clear();
              setCleared(cleared + 1);
            }}
          >
            Clear filters
          </Button>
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
