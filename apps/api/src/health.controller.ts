import { Controller, Get, Logger, ServiceUnavailableException } from '@nestjs/common';
import { findDbError } from './db/db-error.js';
import { PrismaService } from './db/prisma.service.js';
import { ValkeyService } from './valkey/valkey.service.js';

type Status = 'ok' | 'down';

const CHECK_TIMEOUT_MS = 2000;

class CheckTimeoutError extends Error {
  override name = 'CheckTimeoutError';
}

/** A frozen server never answers, and its own timeouts can't fire, so the limit is kept here. */
async function withTimeout(check: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CheckTimeoutError()), CHECK_TIMEOUT_MS);
  });
  try {
    await Promise.race([check, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Names the problem only: error messages can contain hosts, users or connection strings. */
function reason(error: unknown): string {
  const dbError = findDbError(error);
  if (dbError) return dbError.code ? `${dbError.kind} (${dbError.code})` : dbError.kind;
  return error instanceof Error ? error.name : 'unknown error';
}

@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly valkey: ValkeyService,
  ) {}

  @Get()
  async check(): Promise<{ database: Status; queue: Status }> {
    const [database, queue] = await Promise.all([
      this.status('Database', this.prisma.ping()),
      this.status('Queue', this.valkey.ping()),
    ]);
    if (database === 'down' || queue === 'down') {
      throw new ServiceUnavailableException({ database, queue });
    }
    return { database, queue };
  }

  private async status(name: string, check: Promise<void>): Promise<Status> {
    try {
      await withTimeout(check);
      return 'ok';
    } catch (error) {
      this.logger.warn(`${name} check failed: ${reason(error)}`);
      return 'down';
    }
  }
}
