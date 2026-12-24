import { Injectable, Module } from '@nestjs/common';
import { ClockModule } from '../clock.js';
import type { ChannelAdapter, Marketplace } from './channel-adapter.js';
import { LazadaAdapter } from './lazada.adapter.js';
import { MarketplaceTokens } from './marketplace-tokens.js';
import { ShopeeAdapter } from './shopee.adapter.js';

/** Finds the adapter of a marketplace. */
@Injectable()
export class ChannelAdapters {
  private readonly adapters: Record<Marketplace, ChannelAdapter>;

  constructor(shopee: ShopeeAdapter, lazada: LazadaAdapter) {
    this.adapters = { SHOPEE: shopee, LAZADA: lazada };
  }

  of(marketplace: Marketplace): ChannelAdapter {
    return this.adapters[marketplace];
  }
}

@Module({
  imports: [ClockModule],
  providers: [MarketplaceTokens, ShopeeAdapter, LazadaAdapter, ChannelAdapters],
  exports: [ChannelAdapters],
})
export class ChannelsModule {}
