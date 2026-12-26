export interface DbError {
  /** The adapter's name for the problem, e.g. `DatabaseNotReachable`. */
  kind: string;
  /** SQLSTATE, absent when PostgreSQL never answered. */
  code?: string;
}

/**
 * Finds the driver's error inside what Prisma 7 throws. Both raw queries (P2010) and model
 * calls (P2034 and others) carry it in `meta.driverAdapterError`; a failure outside a query,
 * such as on COMMIT, can surface as the adapter's own error.
 */
export function findDbError(error: unknown): DbError | null {
  const { meta } = Object(error) as { meta?: { driverAdapterError?: unknown } };
  const { cause } = Object(meta?.driverAdapterError ?? error) as { cause?: unknown };
  const { kind, originalCode } = Object(cause) as { kind?: unknown; originalCode?: unknown };
  if (typeof kind !== 'string') return null;
  return typeof originalCode === 'string' ? { kind, code: originalCode } : { kind };
}
