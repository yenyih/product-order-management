import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Module,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { AuditModule } from '../audit/audit.module.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser, RequirePermission } from '../auth/session.guard.js';
import type { CurrentStaff } from '../auth/session.service.js';
import { PrismaService } from '../db/prisma.service.js';
import { type MarketplaceFetch, Prisma } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import { id } from '../http/input.js';
import { limit, type Page, pageOf } from '../http/paging.js';
import type { Marketplace } from './channel-adapter.js';
import { ChannelsModule } from './channels.module.js';
import { MarketplaceFetches } from './marketplace-fetches.js';

const listQuery = z.strictObject({ cursor: id.optional(), limit });

type FetchView = Pick<
  MarketplaceFetch,
  | 'id'
  | 'channel'
  | 'kind'
  | 'externalId'
  | 'requestedAt'
  | 'firstTriedAt'
  | 'attempts'
  | 'lastError'
>;

/** Orders and refunds that could not be read from a marketplace for 24 hours. */
@Controller('admin/marketplace-fetches')
export class AdminFetchesController {
  constructor(
    private readonly db: PrismaService,
    private readonly fetches: MarketplaceFetches,
    private readonly audit: AuditService,
  ) {}

  /** Those that were given up, the newest first. */
  @Get()
  @RequirePermission('orders.view')
  async list(
    @Query({ schema: listQuery }) query: z.output<typeof listQuery>,
  ): Promise<Page<FetchView>> {
    const { cursor, limit } = query;
    // Prisma compares the status in a way that can't use the partial index on failed fetches.
    const rows = await this.db.$queryRaw<FetchView[]>`
      SELECT id, channel::text AS channel, kind::text AS kind, "externalId", "requestedAt",
             "firstTriedAt", attempts, "lastError"
      FROM "MarketplaceFetch"
      WHERE status = 'FAILED' ${cursor ? Prisma.sql`AND id < ${cursor}::uuid` : Prisma.empty}
      ORDER BY id DESC LIMIT ${limit + 1}`;
    return pageOf(rows, limit, (last) => last.id);
  }

  @Post(':id/retry')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('orders.manage')
  retry(
    @CurrentUser() staff: CurrentStaff,
    @Param('id', { schema: id }) input: string,
  ): Promise<void> {
    const fetchId = input;
    return this.db.runInTransaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM "MarketplaceFetch" WHERE id = ${fetchId}::uuid FOR UPDATE`;
      const found = await tx.marketplaceFetch.findUnique({ where: { id: fetchId } });
      if (!found) {
        throw new ApiError(HttpStatus.NOT_FOUND, {
          code: 'FETCH_NOT_FOUND',
          message: 'No such order or refund to read',
        });
      }
      const { channel, kind, externalId, status, attempts, lastError } = found;
      if (status !== 'FAILED') {
        throw new ApiError(HttpStatus.CONFLICT, {
          code: 'FETCH_NOT_FAILED',
          message: 'Reading this has not failed, or someone has started it again already',
        });
      }
      await this.fetches.request(tx, channel as Marketplace, kind, [externalId]);
      await this.audit.record(tx, [
        {
          actorId: staff.id,
          action: 'marketplace_fetch.retry',
          entity: 'MarketplaceFetch',
          entityId: fetchId,
          before: { attempts, lastError },
          after: { channel, kind, externalId },
        },
      ]);
    });
  }
}

/** For the API only. */
@Module({ imports: [AuditModule, ChannelsModule], controllers: [AdminFetchesController] })
export class AdminFetchesModule {}
