import { Module } from '@nestjs/common';
import { ProviderClient } from './provider.client.js';
import { TokenStore } from './token.store.js';

@Module({
  providers: [TokenStore, ProviderClient],
  exports: [ProviderClient],
})
export class ProviderModule {}
