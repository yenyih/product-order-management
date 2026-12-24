import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from './db/prisma.service.js';
import { ValkeyService } from './valkey/valkey.service.js';

type Status = 'ok' | 'down';

function status(check: Promise<void>): Promise<Status> {
  return check.then(
    () => 'ok',
    () => 'down',
  );
}

@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly valkey: ValkeyService,
  ) {}

  @Get()
  async check(): Promise<{ database: Status; queue: Status }> {
    const [database, queue] = await Promise.all([
      status(this.prisma.ping()),
      status(this.valkey.ping()),
    ]);
    if (database === 'down' || queue === 'down') {
      throw new ServiceUnavailableException({ database, queue });
    }
    return { database, queue };
  }
}
