import { verifyProvider } from '@esim/domain/signature';
import { Body, Controller, HttpCode, HttpStatus, Module, Post } from '@nestjs/common';
import { webhookSecret } from '../config.js';
import { ApiError } from '../http/api-error.js';
import { OpenTo } from '../http/open-access.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { digestOf } from './digest.js';
import { InboundService } from './inbound.service.js';

interface ProviderEvent {
  code?: unknown;
  data?: unknown;
  sign?: string;
}

/** Takes the provider's events (docs/provider-api.md, section 7). */
@Controller('webhooks/provider')
@OpenTo('signed webhook')
export class ProviderWebhookController {
  private readonly secret = webhookSecret();

  constructor(private readonly inbound: InboundService) {}

  /**
   * Accepts every event with a right signature, whatever it says: the provider sends anything else
   * again. Only this exact reply counts as accepted.
   */
  @Post()
  @HttpCode(HttpStatus.OK)
  async receive(@Body() body: ProviderEvent): Promise<{ code: string; msg: string }> {
    if (!verifyProvider(body, this.secret)) {
      throw new ApiError(HttpStatus.UNAUTHORIZED, {
        code: 'UNAUTHORIZED',
        message: 'Missing or wrong signature',
      });
    }
    // Without the timestamp and signature, which differ between repeats of one event.
    const event = { code: body.code ?? null, data: body.data ?? null };
    await this.inbound.record('PROVIDER', digestOf(event), event);
    return { code: '0000', msg: 'success' };
  }
}

/** For the API only: it needs the webhook secret. */
@Module({
  imports: [OutboxModule],
  controllers: [ProviderWebhookController],
  providers: [InboundService],
})
export class ProviderWebhookModule {}
