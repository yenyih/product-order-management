import { createHash } from 'node:crypto';
import { verifyProvider } from '@esim/domain/signature';
import { Body, Controller, HttpCode, HttpStatus, Module, Post } from '@nestjs/common';
import { webhookSecret } from '../config.js';
import { ApiError } from '../http/api-error.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { InboundService } from './inbound.service.js';

interface ProviderEvent {
  code?: unknown;
  data?: unknown;
  sign?: string;
}

/** Takes the provider's events (docs/provider-api.md, section 7). */
@Controller('webhooks/provider')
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
    const dedupeKey = createHash('sha256').update(canonicalJson(event)).digest('hex');
    await this.inbound.record('PROVIDER', dedupeKey, event);
    return { code: '0000', msg: 'success' };
  }
}

/** The same text for the same JSON value, whatever the order of its keys. */
const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_, item: unknown) =>
    typeof item === 'object' && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );

/** For the API only: it needs the webhook secret. */
@Module({
  imports: [OutboxModule],
  controllers: [ProviderWebhookController],
  providers: [InboundService],
})
export class ProviderWebhookModule {}
