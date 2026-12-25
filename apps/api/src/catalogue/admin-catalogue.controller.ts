import { Controller, Get, HttpCode, HttpStatus, Module, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { AuditModule } from '../audit/audit.module.js';
import { CurrentUser, RequirePermission } from '../auth/session.guard.js';
import type { CurrentStaff } from '../auth/session.service.js';
import { ClockModule } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import { id } from '../http/input.js';
import { limit, type Page, pageOf } from '../http/paging.js';
import { PricingModule } from '../pricing/pricing.service.js';
import { ProviderModule } from '../provider/provider.module.js';
import { ProviderError } from '../provider/provider.types.js';
import { CatalogueModule } from './catalogue.module.js';
import { CatalogueSync } from './catalogue-sync.service.js';

@Module({
  imports: [ClockModule, AuditModule, CatalogueModule, PricingModule, ProviderModule],
  providers: [CatalogueSync],
  exports: [CatalogueSync],
})
export class CatalogueSyncModule {}

const costChangesQuery = z.strictObject({ cursor: id.optional(), limit });

interface CostChangeView {
  id: string;
  detectedAt: Date;
  product: { id: string; productCode: string; name: string };
  oldUsd: string;
  newUsd: string;
}

@Controller('admin/catalogue')
export class AdminCatalogueController {
  constructor(
    private readonly sync: CatalogueSync,
    private readonly db: PrismaService,
  ) {}

  /** When the provider was last asked. */
  @Get()
  @RequirePermission('listings.view')
  state() {
    return this.sync.state();
  }

  /** The newest first. */
  @Get('cost-changes')
  @RequirePermission('profit.view')
  async costChanges(
    @Query({ schema: costChangesQuery }) query: z.output<typeof costChangesQuery>,
  ): Promise<Page<CostChangeView>> {
    const { cursor, limit } = query;
    const rows = await this.db.$queryRaw<CostChangeView[]>`
      SELECT c.id, c."detectedAt", c."oldUsd"::text, c."newUsd"::text,
        json_build_object('id', p.id, 'productCode', p."productCode",
          'name', COALESCE(p.raw->>'productName', p."productCode")) AS product
      FROM "ProviderCostChange" c JOIN "ProviderProduct" p ON p.id = c."productId"
      WHERE ${cursor ? Prisma.sql`c.id < ${cursor}::uuid` : Prisma.sql`true`}
      ORDER BY c.id DESC LIMIT ${limit + 1}`;
    return pageOf(rows, limit, (last) => last.id);
  }

  /** Waits until the run is done, and shows what it found. */
  @Post('sync')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('settings.edit')
  async run(@CurrentUser() staff: CurrentStaff) {
    try {
      return await this.sync.runNow(staff.id);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      throw new ApiError(HttpStatus.BAD_GATEWAY, {
        code: 'PROVIDER_FAILED',
        message: 'The provider did not give us its catalogue. Try again later',
      });
    }
  }
}

/** For the API only. */
@Module({ imports: [CatalogueSyncModule], controllers: [AdminCatalogueController] })
export class AdminCatalogueModule {}
