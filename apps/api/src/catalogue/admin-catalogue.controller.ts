import { Controller, HttpCode, HttpStatus, Module, Post } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { CurrentUser, RequirePermission } from '../auth/session.guard.js';
import type { CurrentStaff } from '../auth/session.service.js';
import { ClockModule } from '../clock.js';
import { ApiError } from '../http/api-error.js';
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

@Controller('admin/catalogue')
export class AdminCatalogueController {
  constructor(private readonly sync: CatalogueSync) {}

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
