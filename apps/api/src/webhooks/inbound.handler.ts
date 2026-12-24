import { Injectable, Logger, Module, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { Clock, ClockModule } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import { EsimStatusService } from '../fulfilment/esim-status.service.js';
import { FulfilmentModule } from '../fulfilment/fulfilment.module.js';
import { IssueService } from '../fulfilment/issue.service.js';
import { OutboxHandlers } from '../outbox/handlers.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { SUCCESS } from '../provider/provider.types.js';

/** Why an event could not be used. It is final: nothing handles the event again. */
type InboundError =
  | 'MALFORMED'
  | 'UNKNOWN_EVENT_TYPE'
  | 'UNKNOWN_PURCHASE'
  /** At least one entry of a status event. The others were applied. */
  | 'UNKNOWN_ESIM'
  | 'UNKNOWN_SOURCE';

/** PostgreSQL can't index much longer values. */
const id = z.string().min(1).max(200);
const time = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
/** An eSIM must not be lost over a detail. */
const optionalText = z.string().min(1).max(200).optional().catch(undefined);

const eventSchema = z.object({
  // Ends up in logs.
  code: z.string().regex(/^\w{1,20}$/),
  data: z.object({ eventType: z.number() }),
});
const resultSchema = z.object({
  data: z.object({ idempotencyKey: id, orderInfo: z.object({ orderNo: id }).optional().catch(undefined) }),
});
const esimSchema = z.object({
  data: z.object({
    orderInfo: z.object({
      orderNo: id,
      iccid: id,
      qrCode: z.string().min(1),
      imsi: optionalText,
      latestActivationTime: optionalText,
    }),
  }),
});
const profileSchema = z.object({
  data: z.object({
    data: z.array(
      z
        .object({ iccid: id, state: id, updateTime: time, iccidOrderList: z.array(id) })
        .transform(({ iccid, state, updateTime, iccidOrderList }) => ({
          orderNos: iccidOrderList,
          iccid,
          value: state,
          at: updateTime,
        })),
    ),
  }),
});
const orderStatusSchema = z.object({
  data: z.object({
    data: z.array(
      z
        .object({ orderNo: id, iccid: id, orderStatus: id, statusChangeTime: time })
        .transform(({ orderNo, iccid, orderStatus, statusChangeTime }) => ({
          orderNos: [orderNo],
          iccid,
          value: orderStatus,
          at: statusChangeTime,
        })),
    ),
  }),
});

/**
 * Handles stored events. It ends each with `processedAt`, and with `error` if the event can't be
 * used, so that the sweep brings back only those that a crash or an outage interrupted.
 */
@Injectable()
export class InboundHandler implements OnModuleInit {
  private readonly logger = new Logger(InboundHandler.name);

  constructor(
    private readonly db: PrismaService,
    private readonly issues: IssueService,
    private readonly statuses: EsimStatusService,
    private readonly clock: Clock,
    private readonly handlers: OutboxHandlers,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('inbound.received', (eventId) => this.handle(eventId));
  }

  private async handle(eventId: string): Promise<void> {
    const event = await this.db.inboundEvent.findUnique({ where: { id: eventId } });
    if (!event || event.processedAt) return;
    const error =
      event.source === 'PROVIDER' ? await this.applyProviderEvent(event.payload) : 'UNKNOWN_SOURCE';
    if (error) this.logger.warn(`Inbound event ${eventId} could not be used: ${error}`);
    await this.db.inboundEvent.updateMany({
      where: { id: eventId, processedAt: null },
      data: { processedAt: await this.clock.now(this.db), error },
    });
  }

  private async applyProviderEvent(payload: unknown): Promise<InboundError | null> {
    const event = eventSchema.safeParse(payload);
    if (!event.success) return 'MALFORMED';
    switch (event.data.data.eventType) {
      case 1:
        return this.applyResult(event.data.code, payload);
      case 4: {
        const profile = profileSchema.safeParse(payload);
        if (!profile.success) return 'MALFORMED';
        const unknown = await this.statuses.applyProfileStates(profile.data.data.data);
        return unknown > 0 ? 'UNKNOWN_ESIM' : null;
      }
      case 5: {
        const status = orderStatusSchema.safeParse(payload);
        if (!status.success) return 'MALFORMED';
        const unknown = await this.statuses.applyOrderStatuses(status.data.data.data);
        return unknown > 0 ? 'UNKNOWN_ESIM' : null;
      }
      default:
        return 'UNKNOWN_EVENT_TYPE';
    }
  }

  private async applyResult(code: string, payload: unknown): Promise<InboundError | null> {
    const result = resultSchema.safeParse(payload);
    if (!result.success) return 'MALFORMED';
    const { idempotencyKey, orderInfo } = result.data.data;
    const isKnown = await this.db.esimPurchase.count({ where: { idempotencyKey } });
    if (!isKnown) return 'UNKNOWN_PURCHASE';
    if (code !== SUCCESS) {
      await this.issues.applyResult({ idempotencyKey, code, orderNo: orderInfo?.orderNo });
      return null;
    }
    const issued = esimSchema.safeParse(payload);
    if (!issued.success) return 'MALFORMED';
    await this.issues.applyResult({ idempotencyKey, code, esim: issued.data.data.orderInfo });
    return null;
  }
}

/** For the worker only: it needs the provider's settings. */
@Module({
  imports: [ClockModule, OutboxModule, FulfilmentModule],
  providers: [InboundHandler],
})
export class InboundModule {}
