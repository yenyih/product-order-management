import { Injectable, Module } from '@nestjs/common';
import { ClockModule } from '../clock.js';
import type { ChannelAdapter, Marketplace } from './channel-adapter.js';
import { MarketplaceTokens } from './marketplace-tokens.js';
import { ShopeeAdapter } from './shopee.adapter.js';

/** Finds the adapter of a marketplace. */
@Injectable()
export class ChannelAdapters {
  private readonly adapters: Partial<Record<Marketplace, ChannelAdapter>>;

  constructor(shopee: ShopeeAdapter) {
    this.adapters = { SHOPEE: shopee };
  }

  of(marketplace: Marketplace): ChannelAdapter {
    const adapter = this.adapters[marketplace];
    if (!adapter) throw new Error(`${marketplace} has no adapter yet`);
    return adapter;
  }
}

@Module({
  imports: [ClockModule],
  providers: [MarketplaceTokens, ShopeeAdapter, ChannelAdapters],
  exports: [ChannelAdapters],
})
export class ChannelsModule {}
