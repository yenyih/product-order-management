import { Module } from '@nestjs/common';
import { DbModule } from './db/db.module.js';
import { HealthController } from './health.controller.js';
import { OutboxModule } from './outbox/outbox.module.js';
import { ValkeyModule } from './valkey/valkey.module.js';

@Module({
  imports: [DbModule.forRoot({ statementTimeoutMs: 5_000 }), ValkeyModule, OutboxModule],
  controllers: [HealthController],
})
export class AppModule {}
