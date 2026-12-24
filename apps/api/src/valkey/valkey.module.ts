import { Module } from '@nestjs/common';
import { ValkeyService } from './valkey.service.js';

@Module({
  providers: [ValkeyService],
  exports: [ValkeyService],
})
export class ValkeyModule {}
