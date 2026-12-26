import { money, toText } from '@esim/domain';
import type { PrismaService } from '../../src/db/prisma.service.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { dayCount, type GroupBy, type ReportFilters } from '../../src/reports/reports.service.js';

// The profit report as it was first written: one count(DISTINCT) for each number of orders. It is
// slow and easy to check, so it says what the quicker one has to answer.

const SUMS = ['unitsSold', 'earnedMyr', 'costMyr', 'providerCreditMyr', 'buyerRefundMyr', 'profitMyr'];
const PARTS = [
  { nameOf: (name: string) => name, only: 'true' },
  ...['ESTIMATED', 'FINAL'].map((state) => ({
    nameOf: (name: string) => state.toLowerCase() + name[0]!.toUpperCase() + name.slice(1),
    only: `state = '${state}'`,
  })),
];
const NAMES = PARTS.flatMap(({ nameOf }) => ['orders', ...SUMS].map(nameOf));
const AGGREGATES = Prisma.raw(
  PARTS.flatMap(({ nameOf, only }) => [
    `count(DISTINCT "orderId") FILTER (WHERE ${only} AND "unitsSold" > 0)::text AS "${nameOf('orders')}"`,
    ...SUMS.map((name) => `sum("${name}") FILTER (WHERE ${only})::text AS "${nameOf(name)}"`),
  ]).join(', '),
);
const KEYS: Record<GroupBy, Prisma.Sql> = {
  day: Prisma.sql`"orderDate"`,
  channel: Prisma.sql`channel`,
  destination: Prisma.sql`"destinationId"`,
};

type Row = Record<string, string | null> & { isTotal: string; key: string | null; name: string | null };

const figuresOf = (row?: Row) =>
  Object.fromEntries(
    NAMES.map((name) => {
      const value = row?.[name] ?? '0';
      return [name, name.endsWith('Myr') ? toText(money(value)) : Number(value)];
    }),
  );

/** What `ReportsService.profit` has to give. */
export async function plainProfitReport(db: PrismaService, filters: ReportFilters, groupBy: GroupBy) {
  const { from, to, channel = null, destinationId = null } = filters;
  const key = KEYS[groupBy];
  const found = await db.$queryRaw<Row[]>`
    SELECT GROUPING(${key})::text AS "isTotal", (${key})::text AS key, ${AGGREGATES},
      ${groupBy === 'destination' ? Prisma.sql`(SELECT name FROM "Destination" WHERE id = f."destinationId")` : Prisma.sql`(${key})::text`} AS name
    FROM "OrderItemFinance" f
    WHERE "orderDate" BETWEEN ${from}::date AND ${to}::date
      AND (${channel}::"Channel" IS NULL OR channel = ${channel}::"Channel")
      AND (${destinationId}::uuid IS NULL OR "destinationId" = ${destinationId}::uuid)
    GROUP BY GROUPING SETS ((${key}), ())
    ORDER BY ${groupBy === 'destination' ? Prisma.sql`name, ${key}` : key}`;
  const totals = figuresOf(found.find(({ isTotal }) => isTotal === '1'));
  const groups = found.filter(({ isTotal }) => isTotal === '0');
  if (groupBy !== 'day') {
    const rows = groups.map((row) => ({ key: row.key, name: row.name ?? 'Unknown', ...figuresOf(row) }));
    return { rows, totals };
  }
  const rows = Array.from({ length: dayCount(from, to) }, (_, index) => {
    const day = new Date(Date.parse(from) + index * 86_400_000).toISOString().slice(0, 10);
    return { key: day, name: day, ...figuresOf(groups.find((row) => row.key === day)) };
  });
  return { rows, totals };
}
