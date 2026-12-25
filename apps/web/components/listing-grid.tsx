'use client';

import Link from 'next/link';
import { type HTMLAttributes, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { inside, move, type Position, type Tier } from '@/lib/listing-grid';
import { SCROLL_AREA } from './data-table';

/** A place of the grid, ready to be shown. */
export interface GridCell {
  priceMyr: string;
  isChosen: boolean;
  /** Another listing that sells it. */
  takenBy?: { id: string; title: string } | null;
  isOffSale?: boolean;
  /** It is in the listing, and must not be. */
  isWrong?: boolean;
  /** Whether a press changes anything. */
  canToggle?: boolean;
}

interface Editing {
  toggle: (option1: string, option2: string) => void;
  toggleLine: (tier: Tier, label: string) => void;
  remove: (tier: Tier, label: string) => void;
}

interface Props {
  title: string;
  /** The data options, and the day options. */
  rows: string[];
  columns: string[];
  corner: string;
  cellAt: (option1: string, option2: string) => GridCell | null;
  /** Listings that have products of this grid. Cells name them by a letter. */
  takers?: { id: string; title: string }[];
}

const FRAME = 'border-b border-r border-line px-2 py-1.5';
const HEAD = `${FRAME} bg-slate-50 text-xs font-medium whitespace-nowrap`;
// Over the cells that scroll under it.
const ROW_HEAD = `${HEAD} sticky left-0 z-[1] text-left`;
// So that a cell that gets the focus is not left under the names of the rows.
const SCROLL_ROOM = 'scroll-ml-32 scroll-mr-4';

const letterOf = (index: number) => (index < 26 ? String.fromCharCode(65 + index) : `${index + 1}`);

/** Scrolls a grid that is wider than its place, and shows that it does. */
function Sideways(props: HTMLAttributes<HTMLDivElement>) {
  const area = useRef<HTMLDivElement>(null);
  const [isWide, setIsWide] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const look = () => {
    const { scrollWidth, clientWidth, scrollLeft } = area.current!;
    // Widths are rounded, each by itself.
    setIsWide(scrollWidth > clientWidth + 1);
    setHasMore(scrollLeft + clientWidth < scrollWidth - 1);
  };
  useEffect(() => {
    const sizes = new ResizeObserver(look);
    sizes.observe(area.current!);
    sizes.observe(area.current!.firstElementChild!);
    return () => sizes.disconnect();
  }, []);
  return (
    <div className="space-y-1">
      {isWide && (
        <p className="text-xs text-muted">There is more than fits here. Scroll sideways to see it.</p>
      )}
      <div className="relative">
        <div {...props} ref={area} onScroll={look} className={SCROLL_AREA} />
        {hasMore && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-px right-px w-8 rounded-r-lg bg-linear-to-l from-slate-900/20 to-transparent"
          />
        )}
      </div>
    </div>
  );
}

/** Data by days, with a price in each place. To look at. */
export function ListingTable({ title, rows, columns, corner, cellAt }: Props) {
  return (
    <Sideways role="region" aria-label={title} tabIndex={0}>
      <table className="border-separate border-spacing-0">
        <caption className="sr-only">{title}</caption>
        <thead>
          <tr>
            <th scope="col" className={ROW_HEAD}>
              {corner}
            </th>
            {columns.map((label) => (
              <th key={label} scope="col" className={`${HEAD} text-right`}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row}>
              <th scope="row" className={ROW_HEAD}>
                {row}
              </th>
              {columns.map((column) => {
                const cell = cellAt(row, column);
                return (
                  <td key={column} className={`${FRAME} text-right tabular-nums`}>
                    {cell ? cell.priceMyr : <span className="text-muted">–</span>}
                    {cell?.isOffSale && <Reason>off sale</Reason>}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </Sideways>
  );
}

const Reason = ({ children }: { children: React.ReactNode }) => (
  <span className="block text-xs text-red-800">{children}</span>
);

/**
 * The same, to choose from. It is one stop for the Tab key: the arrow keys move in it, Space
 * chooses, and Delete takes out a row or column.
 */
export function ListingGrid({
  title,
  rows,
  columns,
  corner,
  cellAt,
  takers = [],
  toggle,
  toggleLine,
  remove,
}: Props & Editing) {
  const table = useRef<HTMLTableElement>(null);
  const [wanted, setWanted] = useState<Position>({ row: 0, column: 0 });
  const at = inside(wanted, rows.length, columns.length);
  /** The row or column that has the focus goes away, and its neighbour gets it. */
  const [removed, setRemoved] = useState(0);
  const focusOn = ({ row, column }: Position) =>
    table.current
      ?.querySelector<HTMLElement>(`[data-row="${row}"][data-column="${column}"]`)
      ?.focus();
  useEffect(() => {
    if (removed === 0) return;
    table.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
  }, [removed]);

  const removeAt = (tier: Tier, label: string, place: Position) => {
    setWanted(place);
    remove(tier, label);
    setRemoved((times) => times + 1);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const to = move(at, event, rows.length, columns.length);
    const row = rows[at.row];
    const column = columns[at.column];
    if (to) {
      setWanted(to);
      focusOn(to);
    } else if (event.key === ' ' || event.key === 'Enter') {
      if (row !== undefined && column !== undefined) toggle(row, column);
      else if (row !== undefined) toggleLine(1, row);
      else if (column !== undefined) toggleLine(2, column);
    } else if (event.key === 'Delete' && row !== undefined && column === undefined) {
      removeAt(1, row, at);
    } else if (event.key === 'Delete' && column !== undefined && row === undefined) {
      removeAt(2, column, at);
    } else return;
    // Neither scrolls the page nor sends the form.
    event.preventDefault();
  };
  /** One place can be reached with the Tab key: where the focus was last. */
  const placeAt = (row: number, column: number) => ({
    'data-row': row,
    'data-column': column,
    tabIndex: at.row === row && at.column === column ? 0 : -1,
    onFocus: () => setWanted({ row, column }),
  });
  const headOf = (tier: Tier, label: string, place: Position) => (
    <span className="inline-flex items-center gap-1">
      <button
        type="button"
        tabIndex={-1}
        title={`Choose or clear all of ${label}`}
        onClick={() => toggleLine(tier, label)}
        className="rounded px-0.5 hover:bg-slate-200"
      >
        {label}
      </button>
      <button
        type="button"
        tabIndex={-1}
        aria-label={`Take out ${label}`}
        title={`Take out ${label}`}
        onClick={() => removeAt(tier, label, place)}
        className="size-6 rounded text-base leading-none text-muted hover:bg-red-100 hover:text-red-800"
      >
        ×
      </button>
    </span>
  );
  return (
    <div className="space-y-2">
      <Sideways>
        <table
          ref={table}
          role="grid"
          aria-label={title}
          aria-multiselectable
          onKeyDown={onKeyDown}
          className="border-separate border-spacing-0"
        >
          <thead>
            <tr>
              <td className={ROW_HEAD}>{corner}</td>
              {columns.map((label, column) => (
                <th
                  key={label}
                  scope="col"
                  {...placeAt(-1, column)}
                  className={`${HEAD} ${SCROLL_ROOM} text-right outline-offset-[-2px]`}
                >
                  {headOf(2, label, { row: -1, column })}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((label, row) => (
              <tr key={label}>
                <th
                  scope="row"
                  {...placeAt(row, -1)}
                  className={`${ROW_HEAD} outline-offset-[-2px]`}
                >
                  {headOf(1, label, { row, column: -1 })}
                </th>
                {columns.map((other, column) => (
                  <Choice
                    key={other}
                    name={`${label}, ${other}`}
                    cell={cellAt(label, other)}
                    takers={takers}
                    place={placeAt(row, column)}
                    onToggle={() => toggle(label, other)}
                  />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </Sideways>
      {takers.length > 0 && (
        <ul className="text-xs text-muted">
          {takers.map(({ id, title: other }, index) => (
            <li key={id}>
              <strong>{letterOf(index)}</strong>: sold in{' '}
              <Link href={`/listings/${id}`}>{other}</Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Choice({
  name,
  cell,
  takers,
  place,
  onToggle,
}: {
  name: string;
  cell: GridCell | null;
  takers: { id: string }[];
  place: object;
  onToggle: () => void;
}) {
  const box = `${FRAME} ${SCROLL_ROOM} h-10 min-w-20 text-right align-middle tabular-nums outline-offset-[-2px]`;
  if (!cell) {
    return (
      <td
        role="gridcell"
        {...place}
        aria-label={`${name}: there is no such product`}
        aria-disabled="true"
        className={`${box} bg-slate-50 text-muted`}
      >
        –
      </td>
    );
  }
  const { priceMyr, isChosen, takenBy, isOffSale, isWrong, canToggle } = cell;
  const says = [
    `MYR ${priceMyr}`,
    isChosen ? 'in this listing' : 'not in this listing',
    takenBy && `sold in “${takenBy.title}” already`,
    isOffSale && 'no longer sold by the provider',
  ];
  const letter = takenBy && letterOf(takers.findIndex(({ id }) => id === takenBy.id));
  const look = isWrong
    ? 'bg-red-50 font-medium text-red-900'
    : isChosen
      ? 'bg-accent-soft font-medium'
      : canToggle
        ? 'text-muted'
        : 'bg-slate-100 text-muted';
  return (
    <td
      role="gridcell"
      {...place}
      aria-label={`${name}: ${says.filter(Boolean).join(', ')}`}
      aria-selected={isChosen}
      aria-disabled={!canToggle}
      title={takenBy ? `Sold in “${takenBy.title}” already` : undefined}
      onClick={onToggle}
      className={`${box} ${look} ${canToggle ? 'cursor-pointer hover:ring-1 hover:ring-accent hover:ring-inset' : 'cursor-not-allowed'}`}
    >
      <span className="flex items-baseline justify-between gap-2">
        {/* Not only a colour. */}
        <span aria-hidden="true">{isChosen ? '✓' : canToggle ? '+' : ''}</span>
        {priceMyr}
      </span>
      {letter && <span className="block text-xs">in {letter}</span>}
      {isOffSale && <span className="block text-xs">off sale</span>}
    </td>
  );
}
