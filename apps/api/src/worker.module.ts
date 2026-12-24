import { Module } from '@nestjs/common';
import { DbModule } from './db/db.module.js';
import { ValkeyModule } from './valkey/valkey.module.js';

@Module({
  imports: [DbModule.forRoot({ statementTimeoutMs: 30_000 }), ValkeyModule],
})
export class WorkerModule {}
