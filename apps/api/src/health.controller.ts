import { Controller, Get, HttpStatus, Logger } from '@nestjs/common';
import { PrismaService } from './db/prisma.service.js';
import { ApiError } from './http/api-error.js';
import { OpenTo } from './http/open-access.js';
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
  const { code } = Object(error) as { code?: unknown };
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.name : 'unknown error';
}

@Controller('health')
@OpenTo('anyone')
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
      throw new ApiError(HttpStatus.SERVICE_UNAVAILABLE, {
        code: 'UNHEALTHY',
        message: 'The database or the queue is down',
        details: { database, queue },
      });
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
