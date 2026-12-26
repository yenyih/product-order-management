import { Module } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { AuditListModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { AdminCatalogueModule } from './catalogue/admin-catalogue.controller.js';
import { AdminFetchesModule } from './channels/admin-fetches.controller.js';
import { WaitingModule } from './dashboard/waiting.controller.js';
import { DbModule } from './db/db.module.js';
import { OrderPageModule } from './fulfilment/order-page.controller.js';
import { HealthController } from './health.controller.js';
import { ApiErrorFilter } from './http/api-error.js';
import { InputPipe } from './http/input.pipe.js';
import { PathFirstInterceptor } from './http/path-first.interceptor.js';
import { AdminListingsModule } from './listings/listings.controller.js';
import { ShopListingsModule } from './listings/shop-listings.controller.js';
import { LoggingModule } from './logging/logging.module.js';
import { AdminOrdersModule } from './orders/admin-orders.controller.js';
import { WebsiteOrdersModule } from './orders/website-orders.controller.js';
import { OutboxModule } from './outbox/outbox.module.js';
import { AdminRefundsModule } from './refunds/admin-refunds.controller.js';
import { WebsiteRefundsModule } from './refunds/website-refunds.controller.js';
import { AdminPricesModule } from './pricing/prices.controller.js';
import { ReportsModule } from './reports/reports.controller.js';
import { ValkeyModule } from './valkey/valkey.module.js';
import { MarketplaceWebhookModule } from './webhooks/marketplace-webhook.controller.js';
import { ProviderWebhookModule } from './webhooks/provider-webhook.controller.js';

@Module({
  imports: [
    LoggingModule,
    DbModule.forRoot({ statementTimeoutMs: 5_000 }),
    ValkeyModule,
    OutboxModule,
    WebsiteOrdersModule,
    WebsiteRefundsModule,
    ProviderWebhookModule,
    MarketplaceWebhookModule,
    OrderPageModule,
    AuthModule,
    AuditListModule,
    AdminOrdersModule,
    AdminRefundsModule,
    AdminFetchesModule,
    AdminPricesModule,
    AdminCatalogueModule,
    AdminListingsModule,
    ShopListingsModule,
    ReportsModule,
    WaitingModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_FILTER, useClass: ApiErrorFilter },
    { provide: APP_INTERCEPTOR, useClass: PathFirstInterceptor },
    { provide: APP_PIPE, useClass: InputPipe },
  ],
})
export class AppModule {}
