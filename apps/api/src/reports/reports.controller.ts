import type { ServerResponse } from 'node:http';
import { Controller, Get, Module, Query, Res } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../auth/session.guard.js';
import { Channel } from '../generated/prisma/client.js';
import { toCsv } from '../http/csv.js';
import { id } from '../http/input.js';
import {
  BEST_SELLER_COLUMNS,
  dayCount,
  PROFIT_COLUMNS,
  REFUND_RATE_COLUMNS,
  ReportsService,
} from './reports.service.js';

const MAX_DAYS = 366;

/** A Malaysian calendar date. The range is that of `time` in input.ts. */
const day = z.iso.date().regex(/^20/, 'Not a likely date');

const filters = {
  from: day,
  to: day,
  channel: z.enum(Channel).optional(),
  destination: id.optional(),
  format: z.enum(['json', 'csv']).default('json'),
};
const groupBy = z.enum(['day', 'channel', 'destination']).default('day');

/** The query of one report: what all of them take, and what this one takes besides. */
const reportQuery = <S extends z.ZodRawShape>(own: S) =>
  z
    .strictObject({ ...filters, ...own })
    .superRefine((input, context) => {
      const { from, to } = input as { from: string; to: string };
      // Runs for invalid dates too, which have an error already.
      if (![from, to].every((date) => day.safeParse(date).success)) return;
      const days = dayCount(from, to);
      if (days >= 1 && days <= MAX_DAYS) return;
      const message = days < 1 ? 'Is before from' : `The period has more than ${MAX_DAYS} days`;
      context.addIssue({ code: 'custom', path: ['to'], message });
    });

const groupedQuery = reportQuery({ groupBy });
const bestSellersQuery = reportQuery({
  sort: z.enum(['units', 'profit']).default('units'),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** Sends the CSV as a file that is named after the report and its period. */
function file(
  response: ServerResponse,
  report: string,
  { from, to }: { from: string; to: string },
  csv: string,
): string {
  response.setHeader('Content-Type', 'text/csv; charset=utf-8');
  response.setHeader('Content-Disposition', `attachment; filename="${report}-${from}-to-${to}.csv"`);
  return csv;
}

/** A row of totals for a table whose rows have a key and a name. */
const groupedCsv = <C extends string>(
  columns: readonly C[],
  { rows, totals }: { rows: object[]; totals: object },
) => toCsv<string>(['key', 'name', ...columns], [...rows, { name: 'Total', ...totals }]);

/** All three are one page of the back office, and need the same permission. */
@Controller('admin/reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('profit')
  @RequirePermission('profit.view')
  async profit(
    @Query({ schema: groupedQuery }) input: z.output<typeof groupedQuery>,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const { format, destination, groupBy, ...query } = input;
    const report = await this.reports.profit({ ...query, destinationId: destination }, groupBy);
    if (format === 'csv') {
      return file(response, 'profit', query, groupedCsv(PROFIT_COLUMNS, report));
    }
    return { from: query.from, to: query.to, groupBy, ...report };
  }

  @Get('refund-rate')
  @RequirePermission('profit.view')
  async refundRate(
    @Query({ schema: groupedQuery }) input: z.output<typeof groupedQuery>,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const { format, destination, groupBy, ...query } = input;
    const report = await this.reports.refundRate({ ...query, destinationId: destination }, groupBy);
    if (format === 'csv') {
      return file(response, 'refund-rate', query, groupedCsv(REFUND_RATE_COLUMNS, report));
    }
    return { from: query.from, to: query.to, groupBy, ...report };
  }

  @Get('best-sellers')
  @RequirePermission('profit.view')
  async bestSellers(
    @Query({ schema: bestSellersQuery }) input: z.output<typeof bestSellersQuery>,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const { format, destination, sort, limit, ...query } = input;
    const filtered = { ...query, destinationId: destination };
    const report = await this.reports.bestSellers(filtered, sort, limit);
    if (format === 'csv') {
      const { rows, unknownProduct, totals } = report;
      const all = [...rows, ...(unknownProduct ? [unknownProduct] : [])];
      const csv = toCsv<string>(BEST_SELLER_COLUMNS, [...all, { name: 'Total', ...totals }]);
      return file(response, 'best-sellers', query, csv);
    }
    return { from: query.from, to: query.to, sort, limit, ...report };
  }
}

/** For the API only. */
@Module({ controllers: [ReportsController], providers: [ReportsService] })
export class ReportsModule {}
