import { Logger, type OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { databaseUrl } from '../config.js';
import { PrismaClient } from '../generated/prisma/client.js';
import { TimedClient } from './timed-client.js';
import { type Tx, runInTransaction } from './transaction.js';

export interface DbOptions {
  statementTimeoutMs: number;
}

const PING_TIMEOUT_MS = 2000;

export class PrismaService extends PrismaClient implements OnModuleDestroy {
  private readonly pool: pg.Pool;

  constructor({ statementTimeoutMs }: DbOptions) {
    const pool = new pg.Pool({
      Client: TimedClient,
      connectionString: databaseUrl(),
      connectionTimeoutMillis: 2000,
      // Session settings are part of the connection, so every pooled connection has them.
      statement_timeout: statementTimeoutMs,
      lock_timeout: 3000,
      idle_in_transaction_session_timeout: 10_000,
      // The adapter reads and writes timestamps as UTC without checking the session's zone. Compiling
      // a query (jit) took 0.3 s for sweeps that then run in 15 ms, and made no report faster.
      options: '-c TimeZone=UTC -c jit=off',
    });
    // The pool replaces an idle connection that breaks, but unheard errors would end the process.
    pool.on('error', (error: Error & { code?: string }) =>
      new Logger(PrismaService.name).warn(`Idle connection lost: ${error.code ?? error.name}`),
    );
    super({
      adapter: new PrismaPg(pool),
      transactionOptions: {
        isolationLevel: 'ReadCommitted',
        // Prisma's own limit on a whole transaction. Its default of 5 s would cut off
        // statements PostgreSQL still allows.
        timeout: statementTimeoutMs * 2,
      },
    });
    this.pool = pool;
  }

  runInTransaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return runInTransaction(this, work);
  }

  /**
   * Skips Prisma, which can't give up on a query: when the server hangs, the driver's own timeout
   * closes the connection, so repeated checks don't use up the pool.
   */
  async ping(): Promise<void> {
    const query: pg.QueryConfig & { query_timeout: number } = {
      text: 'SELECT 1',
      query_timeout: PING_TIMEOUT_MS,
    };
    await this.pool.query(query);
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
    await this.pool.end();
  }
}
