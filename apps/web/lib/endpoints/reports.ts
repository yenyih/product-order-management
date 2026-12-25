import { apiFetch, withQuery } from '../api.ts';

export type GroupBy = 'day' | 'channel' | 'destination';
export type ReportName = 'profit' | 'refund-rate' | 'best-sellers';

/** Each amount three times: of everything, of what is estimated, and of what is final. */
export interface ProfitFigures {
  orders: number;
  unitsSold: number;
  earnedMyr: string;
  costMyr: string;
  providerCreditMyr: string;
  buyerRefundMyr: string;
  profitMyr: string;
  estimatedOrders: number;
  estimatedProfitMyr: string;
  finalOrders: number;
  finalProfitMyr: string;
}

export interface RefundFigures {
  unitsSold: number;
  unitsRefunded: number;
  /** In percent. Null if nothing was sold. */
  refundRate: string | null;
  buyerRefundMyr: string;
}

export interface ProductFigures {
  unitsSold: number;
  unitsRefunded: number;
  profitMyr: string;
  /** The part of it that isn't final. */
  estimatedProfitMyr: string;
}

/** A group of a report. `key` is a day, a channel or a destination's id. Null is unknown. */
export type Group<F> = F & { key: string | null; name: string };
export interface GroupedReport<F> {
  groupBy: GroupBy;
  rows: Group<F>[];
  totals: F;
}

export interface ProductLine extends ProductFigures {
  productCode: string | null;
  name: string;
  destination: string;
}
export interface BestSellers {
  /** The first ones. */
  rows: ProductLine[];
  /** Everything sold of which we don't know the product. */
  unknownProduct: ProductLine | null;
  /** Of all products, also those that are not in `rows`. */
  totals: ProductFigures;
}

export interface ReportQuery {
  /** Malaysian days, both included. */
  from: string;
  to: string;
  channel?: string;
  destination?: string;
  groupBy?: string;
  sort?: string;
  limit?: string;
}

export const reportPath = (report: ReportName, query: ReportQuery, format?: 'csv') =>
  withQuery(`/admin/reports/${report}`, { ...query, format });

/** The API itself gives up after 35 seconds. */
const REPORT_MS = 45_000;
export const readReport = <T>(path: string) => apiFetch<T>(path, {}, REPORT_MS);
