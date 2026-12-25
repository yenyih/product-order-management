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
 * A report of a year takes about a second, and each writes up to 60 MB of temporary files. Ten at
 * once had all 10 connections of the API, so that every other request failed. These leave seven.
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

/**
 * An order counts once in each group in which units of it were sold, and once in the totals. The
 * others still count in the sums: a cancelled order can have cost us money.
 */
const PROFIT_AGGREGATES = Prisma.join(
  PARTS.flatMap(({ prefix, only }) => [
    Prisma.sql`count(DISTINCT "orderId") FILTER (WHERE ${only} AND "unitsSold" > 0)
      AS ${Prisma.raw(`"${nameOf(prefix, 'orders')}"`)}`,
    ...SUMS.map(
      (figure) => Prisma.sql`sum(${Prisma.raw(`"${figure}"`)}) FILTER (WHERE ${only})
        AS ${Prisma.raw(`"${nameOf(prefix, figure)}"`)}`,
    ),
  ]),
);

/** Without units sold there is no rate. PostgreSQL rounds a half away from zero. */
const REFUND_AGGREGATES = Prisma.sql`
  sum("unitsSold") AS "unitsSold", sum("unitsRefunded") AS "unitsRefunded",
  round(sum("unitsRefunded") * 100.0 / NULLIF(sum("unitsSold"), 0), 2) AS "refundRate",
  sum("buyerRefundMyr") AS "buyerRefundMyr"`;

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
    return this.grouped(filters, groupBy, PROFIT_AGGREGATES, columns, profitFigures);
  }

  refundRate(filters: ReportFilters, groupBy: GroupBy) {
    const columns = REFUND_RATE_COLUMNS;
    return this.grouped(filters, groupBy, REFUND_AGGREGATES, columns, refundFigures);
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
    aggregates: Prisma.Sql,
    columns: readonly string[],
    figuresOf: (row?: Sums) => F,
  ) {
    const key = KEYS[groupBy];
    const isDestination = groupBy === 'destination';
    const found = await this.read<GroupRow>(Prisma.sql`
      WITH g AS (
        SELECT GROUPING(${key}) = 1 AS "isTotal", ${key} AS key, ${aggregates}
        FROM "OrderItemFinance" WHERE ${whereOf(filters)}
        GROUP BY GROUPING SETS ((${key}), ())
      )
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
