import { Module } from '@nestjs/common';
import { ClockModule } from '../clock.js';
import { ProviderClient } from './provider.client.js';
import { TokenStore } from './token.store.js';

@Module({
  imports: [ClockModule],
  providers: [TokenStore, ProviderClient],
  exports: [ProviderClient],
})
export class ProviderModule {}
