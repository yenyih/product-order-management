import { Module } from '@nestjs/common';
import { DbModule } from './db/db.module.js';
import { HealthController } from './health.controller.js';
import { ValkeyModule } from './valkey/valkey.module.js';

@Module({
  imports: [DbModule.forRoot({ statementTimeoutMs: 5_000 }), ValkeyModule],
  controllers: [HealthController],
})
export class AppModule {}
