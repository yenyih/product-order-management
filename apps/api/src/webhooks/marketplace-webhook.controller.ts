import { createHash } from 'node:crypto';
import { Body, Controller, Headers, HttpCode, HttpStatus, Module, Post } from '@nestjs/common';
import type { Marketplace } from '../channels/channel-adapter.js';
import { ChannelAdapters, ChannelsModule } from '../channels/channels.module.js';
import { parseJson } from '../channels/wire.js';
import { ApiError } from '../http/api-error.js';
import { OpenTo } from '../http/open-access.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { InboundService } from './inbound.service.js';

/**
 * Takes the marketplaces' pushes. It only stores them, as neither waits long for the reply: Lazada
 * 500 ms (https://open.lazada.com/apps/doc/doc?nodeId=29524&docId=120168), Shopee 3 seconds
 * (https://open.shopee.com/push-mechanism/1). Shopee also wants the reply to be empty
 * (https://open.shopee.com/developer-guide/18).
 */
@Controller('webhooks')
@OpenTo('signed webhook')
export class MarketplaceWebhookController {
  constructor(
    private readonly inbound: InboundService,
    private readonly adapters: ChannelAdapters,
  ) {}

  @Post('shopee')
  @HttpCode(HttpStatus.OK)
  shopee(@Body() body: unknown, @Headers() headers: Record<string, string>): Promise<void> {
    return this.receive('SHOPEE', body, headers);
  }

  @Post('lazada')
  @HttpCode(HttpStatus.OK)
  lazada(@Body() body: unknown, @Headers() headers: Record<string, string>): Promise<void> {
    return this.receive('LAZADA', body, headers);
  }

  /** `body` is a Buffer (see limitBodies), or nothing usable if none was sent. */
  private async receive(
    marketplace: Marketplace,
    body: unknown,
    headers: Record<string, string>,
  ): Promise<void> {
    const adapter = this.adapters.of(marketplace);
    if (!Buffer.isBuffer(body) || !adapter.verifyPush(body, headers)) {
      throw new ApiError(HttpStatus.UNAUTHORIZED, {
        code: 'UNAUTHORIZED',
        message: 'Missing or wrong signature',
      });
    }
    let payload: unknown = null;
    let dedupeKey: string;
    try {
      payload = parseJson(body.toString('utf8'));
      ({ dedupeKey } = adapter.parsePush(payload));
    } catch {
      // Accepted all the same, or it would be sent again. The worker marks it as malformed.
      dedupeKey = createHash('sha256').update(body).digest('hex');
    }
    await this.inbound.record(marketplace, dedupeKey, payload);
  }
}

@Module({
  imports: [OutboxModule, ChannelsModule],
  controllers: [MarketplaceWebhookController],
  providers: [InboundService],
})
export class MarketplaceWebhookModule {}
