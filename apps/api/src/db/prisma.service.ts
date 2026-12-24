import type { OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { loadConfig } from '../config.js';
import { PrismaClient } from '../generated/prisma/client.js';
import { type Tx, runInTransaction } from './transaction.js';

export interface DbOptions {
  statementTimeoutMs: number;
}

export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor({ statementTimeoutMs }: DbOptions) {
    super({
      // Session settings are part of the connection, so every pooled connection has them.
      adapter: new PrismaPg({
        connectionString: loadConfig().databaseUrl,
        connectionTimeoutMillis: 2000,
        statement_timeout: statementTimeoutMs,
        lock_timeout: 3000,
        idle_in_transaction_session_timeout: 10_000,
        // The adapter reads and writes timestamps as UTC without checking the session's zone.
        options: '-c TimeZone=UTC',
      }),
      transactionOptions: {
        isolationLevel: 'ReadCommitted',
        // Prisma's own limit on a whole transaction. Its default of 5 s would cut off
        // statements PostgreSQL still allows.
        timeout: statementTimeoutMs * 2,
      },
    });
  }

  runInTransaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return runInTransaction(this, work);
  }

  async ping(): Promise<void> {
    await this.$queryRaw`SELECT 1`;
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
