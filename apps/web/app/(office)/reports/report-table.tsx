import type { ReactNode } from 'react';
import { ScrollArea } from '@/components/data-table';

export interface ReportColumn<F> {
  head: string;
  /** The figure of a row, or of the totals. */
  cell: (figures: F) => ReactNode;
}

/** Rows with a name and figures, and the totals as the API sends them. */
export function ReportTable<F, R extends F>({
  title,
  nameHead,
  columns,
  rows,
  nameOf,
  keyOf,
  totalName,
  totals,
}: {
  title: string;
  nameHead: string;
  columns: ReportColumn<F>[];
  rows: R[];
  nameOf: (row: R) => ReactNode;
  keyOf: (row: R) => string;
  totalName: string;
  totals: F;
}) {
  const line = (figures: F) =>
    columns.map(({ head, cell }) => (
      <td key={head} className="px-3 py-1.5 text-right whitespace-nowrap tabular-nums">
        {cell(figures)}
      </td>
    ));
  return (
    <ScrollArea title={title}>
      <table className="w-full text-left">
        <caption className="sr-only">{title}</caption>
        <thead className="border-b border-line bg-slate-50 text-xs text-muted">
          <tr>
            <th scope="col" className="px-3 py-2 font-medium">
              {nameHead}
            </th>
            {columns.map(({ head }) => (
              <th key={head} scope="col" className="px-3 py-2 text-right font-medium">
                {head}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {/* First, so that nobody has to scroll past a year of days. */}
          <tr className="bg-slate-50 font-semibold" data-testid="totals">
            <th scope="row" className="px-3 py-1.5">
              {totalName}
            </th>
            {line(totals)}
          </tr>
          {rows.map((row) => (
            <tr key={keyOf(row)} className="hover:bg-slate-50">
              <th scope="row" className="px-3 py-1.5 font-normal">
                {nameOf(row)}
              </th>
              {line(row)}
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollArea>
  );
}
