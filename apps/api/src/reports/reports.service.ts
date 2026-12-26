import { type Channel, money, toText } from '@esim/domain';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { busy } from '../http/api-error.js';
import { atMost } from '../http/at-most.js';

// The reports read OrderItemFinance, so that they agree with the profit on each order. One
// statement gives the rows and the totals, so that both show the same moment.

export interface ReportFilters {
  /** Malaysian dates as YYYY-MM-DD, both included. */
  from: string;
  to: string;
  channel?: Channel;
  destinationId?: string;
}

export type GroupBy = 'day' | 'channel' | 'destination';
export type BestSellerSort = 'units' | 'profit';

const STATEMENT_TIMEOUT_MS = 30_000;

/**
 * A report of a year takes about half a second, and longer beside others. Ten at once had all 10
 * connections of the API, so that every other request failed. These leave seven.
 *
 * A report runs to its end and keeps its place even if whoever asked has left. So one person who
 * reloads again and again can fill all places for a few seconds, and others get a 503 meanwhile.
 */
const MAX_RUNNING = 3;
/** Two more rounds, which is a few seconds. */
const MAX_WAITING = 6;
const limited = atMost(MAX_RUNNING, MAX_WAITING, () => busy('reports', 5));

const UNKNOWN = 'Unknown';

/** What `groupBy` groups by. Only these go into the SQL. */
const KEYS: Record<GroupBy, Prisma.Sql> = {
  day: Prisma.sql`"orderDate"`,
  channel: Prisma.sql`channel`,
  destination: Prisma.sql`"destinationId"`,
};

const SUMS = [
  'unitsSold',
  'earnedMyr',
  'costMyr',
  'providerCreditMyr',
  'buyerRefundMyr',
  'profitMyr',
] as const;
const FIGURES = ['orders', ...SUMS] as const;
/** Each figure for all rows, and again for those of one state. */
const PARTS = [
  { prefix: '', only: Prisma.sql`true` },
  { prefix: 'estimated', only: Prisma.sql`state = 'ESTIMATED'` },
  { prefix: 'final', only: Prisma.sql`state = 'FINAL'` },
];

type Figure = (typeof FIGURES)[number];
const nameOf = (prefix: string, figure: Figure) =>
  prefix ? `${prefix}${figure[0]!.toUpperCase()}${figure.slice(1)}` : figure;

export const PROFIT_COLUMNS = PARTS.flatMap(({ prefix }) =>
  FIGURES.map((figure) => nameOf(prefix, figure)),
);
export const REFUND_RATE_COLUMNS = [
  'unitsSold',
  'unitsRefunded',
  'refundRate',
  'buyerRefundMyr',
] as const;
export const BEST_SELLER_COLUMNS = [
  'productCode',
  'name',
  'destination',
  'unitsSold',
  'unitsRefunded',
  'profitMyr',
  'estimatedProfitMyr',
] as const;

const SUMMED = Prisma.raw(SUMS.map((figure) => `sum("${figure}") AS "${figure}"`).join(', '));
const SUMS_OF_PARTS = Prisma.join(
  PARTS.flatMap(({ prefix, only }) =>
    SUMS.map(
      (figure) => Prisma.sql`sum(${Prisma.raw(`"${figure}"`)}) FILTER (WHERE ${only})
        AS ${Prisma.raw(`"${nameOf(prefix, figure)}"`)}`,
    ),
  ),
);

const STATES_SOLD = Prisma.sql`
  bool_or(state = 'ESTIMATED') AS "isEstimated", bool_or(state = 'FINAL') AS "isFinal"`;
const ORDER_COUNTS = Prisma.sql`
  count(*) AS orders, count(*) FILTER (WHERE "isEstimated") AS "estimatedOrders",
  count(*) FILTER (WHERE "isFinal") AS "finalOrders"`;

/**
 * How many orders each group has, and all of them. An order counts once in each group in which units
 * of it were sold, and once in the totals. Grouping the items by order is quicker than
 * count(DISTINCT), which sorts all of them for each number. An order has one day: with that in
 * front, the items come from the index in the order in which they are grouped.
 */
function orderCounts(groupBy: GroupBy, where: Prisma.Sql): Prisma.Sql {
  const key = KEYS[groupBy];
  const sold = Prisma.sql`FROM "OrderItemFinance" WHERE ${where} AND "unitsSold" > 0`;
  // An order can have several destinations, so the totals need a count of their own.
  if (groupBy === 'destination') {
    return Prisma.sql`
      SELECT "isTotal", key, ${ORDER_COUNTS} FROM (
        SELECT GROUPING(${key}) = 1 AS "isTotal", ${key} AS key, ${STATES_SOLD} ${sold}
        GROUP BY GROUPING SETS (("orderDate", "orderId", ${key}), ("orderDate", "orderId"))) o
      GROUP BY "isTotal", key`;
  }
  // It has only one day and one channel, so the groups add up.
  return Prisma.sql`
    SELECT GROUPING(key) = 1 AS "isTotal", key, ${ORDER_COUNTS} FROM (
      SELECT ${key} AS key, ${STATES_SOLD} ${sold} GROUP BY "orderDate", "orderId", ${key}) o
    GROUP BY GROUPING SETS ((key), ())`;
}

/**
 * The sums include orders of which nothing was sold: a cancelled one can have cost us money. They
 * are made by group and state first, which leaves few rows to add up for all the figures.
 */
const profitGroups = (groupBy: GroupBy, where: Prisma.Sql) => Prisma.sql`
  counts AS (${orderCounts(groupBy, where)}
  ), sums AS (
    SELECT ${KEYS[groupBy]} AS key, state, ${SUMMED}
    FROM "OrderItemFinance" WHERE ${where} GROUP BY ${KEYS[groupBy]}, state
  ), amounts AS (
    SELECT GROUPING(key) = 1 AS "isTotal", key, ${SUMS_OF_PARTS}
    FROM sums GROUP BY GROUPING SETS ((key), ())
  ), g AS (
    SELECT a.*, c.orders, c."estimatedOrders", c."finalOrders"
    -- The key is null for items without a destination.
    FROM amounts a LEFT JOIN counts c ON c."isTotal" = a."isTotal" AND c.key IS NOT DISTINCT FROM a.key
  )`;

/** Without units sold there is no rate. PostgreSQL rounds a half away from zero. */
const refundGroups = (groupBy: GroupBy, where: Prisma.Sql) => Prisma.sql`
  g AS (
    SELECT GROUPING(${KEYS[groupBy]}) = 1 AS "isTotal", ${KEYS[groupBy]} AS key,
      sum("unitsSold") AS "unitsSold", sum("unitsRefunded") AS "unitsRefunded",
      round(sum("unitsRefunded") * 100.0 / NULLIF(sum("unitsSold"), 0), 2) AS "refundRate",
      sum("buyerRefundMyr") AS "buyerRefundMyr"
    FROM "OrderItemFinance" WHERE ${where}
    GROUP BY GROUPING SETS ((${KEYS[groupBy]}), ())
  )`;

/** Sums arrive as text or null, as they are numeric or bigint in SQL. */
type Sums = Record<string, string | null>;
type GroupRow = { isTotal: boolean; key: string | null; name: string | null; figures: Sums };
type ProductRow = Sums & {
  isTotal: string;
  productId: string | null;
  productCode: string | null;
  name: string | null;
  destination: string | null;
};

/** `g`.name as text, for each. Only names from the column lists above go in. */
const asText = (names: readonly string[]) =>
  Prisma.raw(names.map((name) => `'${name}', g."${name}"::text`).join(', '));

const moneyOf = (value: string | null | undefined) => toText(money(value ?? '0'));
const countOf = (value: string | null | undefined) => Number(value ?? 0);
const valueOf = (name: string, value: string | null | undefined) =>
  name.endsWith('Myr') ? moneyOf(value) : countOf(value);

const profitFigures = (row?: Sums) =>
  Object.fromEntries(PROFIT_COLUMNS.map((name) => [name, valueOf(name, row?.[name])]));

const refundFigures = (row?: Sums) => ({
  unitsSold: countOf(row?.unitsSold),
  unitsRefunded: countOf(row?.unitsRefunded),
  refundRate: row?.refundRate ?? null,
  buyerRefundMyr: moneyOf(row?.buyerRefundMyr),
});

const productFigures = (row?: Sums) => ({
  unitsSold: countOf(row?.unitsSold),
  unitsRefunded: countOf(row?.unitsRefunded),
  profitMyr: moneyOf(row?.profitMyr),
  estimatedProfitMyr: moneyOf(row?.estimatedProfitMyr),
});

@Injectable()
export class ReportsService {
  constructor(private readonly db: PrismaService) {}

  profit(filters: ReportFilters, groupBy: GroupBy) {
    const columns = PROFIT_COLUMNS;
    return this.grouped(filters, groupBy, profitGroups, columns, profitFigures);
  }

  refundRate(filters: ReportFilters, groupBy: GroupBy) {
    const columns = REFUND_RATE_COLUMNS;
    return this.grouped(filters, groupBy, refundGroups, columns, refundFigures);
  }

  /** The products with the most units or profit. The totals are about all of them. */
  async bestSellers(filters: ReportFilters, sort: BestSellerSort, limit: number) {
    const by = sort === 'units' ? Prisma.sql`g."unitsSold"` : Prisma.sql`g."profitMyr"`;
    const found = await this.read<ProductRow>(Prisma.sql`
      WITH g AS (
        SELECT GROUPING("productId") AS "isTotal", "productId",
          sum("unitsSold") AS "unitsSold", sum("unitsRefunded") AS "unitsRefunded",
          sum("profitMyr") AS "profitMyr",
          sum("profitMyr") FILTER (WHERE state = 'ESTIMATED') AS "estimatedProfitMyr"
        FROM "OrderItemFinance" WHERE ${whereOf(filters)}
        GROUP BY GROUPING SETS (("productId"), ())
      ), ranked AS (
        SELECT g.*, p."productCode", COALESCE(p.raw->>'productName', p."productCode") AS name,
          d.name AS destination,
          -- Items without a product take no place from the others.
          row_number() OVER (PARTITION BY g."isTotal", g."productId" IS NULL
            ORDER BY ${by} DESC, p."productCode") AS place
        FROM g LEFT JOIN "ProviderProduct" p ON p.id = g."productId"
        LEFT JOIN "Destination" d ON d.id = p."destinationId"
      )
      SELECT "isTotal"::text, "productId", "productCode", name, destination, "unitsSold"::text,
        "unitsRefunded"::text, "profitMyr"::text, "estimatedProfitMyr"::text
      FROM ranked WHERE ranked."isTotal" = 1 OR "productId" IS NULL OR place <= ${limit}
      ORDER BY ranked."isTotal", place`);
    const rowOf = (row: ProductRow) => ({
      productCode: row.productCode,
      name: row.name ?? UNKNOWN,
      destination: row.destination ?? UNKNOWN,
      ...productFigures(row),
    });
    const groups = found.filter((row) => row.isTotal === '0');
    const unknown = groups.find((row) => row.productId === null);
    return {
      rows: groups.filter((row) => row.productId !== null).map(rowOf),
      unknownProduct: unknown ? rowOf(unknown) : null,
      totals: productFigures(found.find((row) => row.isTotal === '1')),
    };
  }

  /** By day, each day of the period has a row. Otherwise only the groups that have something. */
  private async grouped<F>(
    filters: ReportFilters,
    groupBy: GroupBy,
    /** The CTEs that end in `g`: a row for each group, and one for the totals. */
    groupsOf: (groupBy: GroupBy, where: Prisma.Sql) => Prisma.Sql,
    columns: readonly string[],
    figuresOf: (row?: Sums) => F,
  ) {
    const isDestination = groupBy === 'destination';
    const found = await this.read<GroupRow>(Prisma.sql`
      WITH ${groupsOf(groupBy, whereOf(filters))}
      SELECT g."isTotal", g.key::text AS key,
        ${isDestination ? Prisma.sql`d.name` : Prisma.sql`g.key::text`} AS name,
        json_build_object(${asText(columns)}) AS figures
      FROM g ${isDestination ? Prisma.sql`LEFT JOIN "Destination" d ON d.id = g.key` : Prisma.empty}
      -- Channels in the order of their type, destinations by name with the unknown one last.
      ORDER BY ${isDestination ? Prisma.sql`d.name, g.key` : Prisma.sql`g.key`}`);
    const groups = found.filter((row) => !row.isTotal);
    const byDay = new Map(groups.map((row) => [row.key, row.figures]));
    const rows =
      groupBy === 'day'
        ? daysOf(filters).map((day) => ({ key: day, name: day, ...figuresOf(byDay.get(day)) }))
        : groups.map(({ key, name, figures }) => ({
            key,
            name: name ?? UNKNOWN,
            ...figuresOf(figures),
          }));
    return { rows, totals: figuresOf(found.find((row) => row.isTotal)?.figures) };
  }

  /** In a transaction that can't write, with more time than other requests get. 503 if too many are. */
  private read<T>(query: Prisma.Sql): Promise<T[]> {
    return limited(() =>
      this.db.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET TRANSACTION READ ONLY`;
          await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
          return tx.$queryRaw<T[]>(query);
        },
        { timeout: STATEMENT_TIMEOUT_MS + 5_000 },
      ),
    );
  }
}

function whereOf({ from, to, channel, destinationId }: ReportFilters): Prisma.Sql {
  return Prisma.join(
    [
      Prisma.sql`"orderDate" BETWEEN ${from}::date AND ${to}::date`,
      ...(channel ? [Prisma.sql`channel = ${channel}::"Channel"`] : []),
      ...(destinationId ? [Prisma.sql`"destinationId" = ${destinationId}::uuid`] : []),
    ],
    ' AND ',
  );
}

const DAY_MS = 86_400_000;

/** Both ends included. */
export const dayCount = (from: string, to: string): number =>
  (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;

const daysOf = ({ from, to }: ReportFilters): string[] =>
  Array.from({ length: dayCount(from, to) }, (_, index) =>
    new Date(Date.parse(from) + index * DAY_MS).toISOString().slice(0, 10),
  );
