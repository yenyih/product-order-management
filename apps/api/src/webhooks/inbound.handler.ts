import { Injectable, Logger, Module, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { ChannelsModule, ChannelAdapters } from '../channels/channels.module.js';
import { MalformedPushError, type Marketplace } from '../channels/channel-adapter.js';
import { MarketplaceFetches } from '../channels/marketplace-fetches.js';
import { reasonOf } from '../channels/try-later.js';
import { Clock, ClockModule, isLikelyTime } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import {
  EsimStatusService,
  type StatusChange,
  type Unapplied,
} from '../fulfilment/esim-status.service.js';
import { FulfilmentModule } from '../fulfilment/fulfilment.module.js';
import { IssueService, type ResultError } from '../fulfilment/issue.service.js';
import { OutboxHandlers } from '../outbox/handlers.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { SUCCESS } from '../provider/provider.types.js';

const HOUR_MS = 60 * 60_000;
/** How long a status event waits for the eSIM of an order that we know. */
const WAIT_FOR_ESIM_MS = HOUR_MS;
/** After this long, an event that still fails is given up. */
const GIVE_UP_AFTER_MS = 24 * HOUR_MS;

/**
 * Why an event, or a part of it, could not be used. Several are joined by commas. It is final:
 * nothing handles the event again.
 */
type InboundError =
  | 'MALFORMED'
  /** So many entries of a status event. The others were applied. */
  | `MALFORMED_ENTRIES:${number}`
  | 'UNKNOWN_EVENT_TYPE'
  /** At least one entry of a status event. The others were applied. */
  | 'UNKNOWN_ESIM'
  | 'GAVE_UP'
  | ResultError;

interface Handled {
  errors: InboundError[];
  /** A part of the event has to wait, and all of it is applied again later. */
  isEarly?: boolean;
  /** What a push named, saved together with the end of the event. */
  toFetch?: { marketplace: Marketplace; kind: 'ORDER' | 'REFUND'; externalId: string };
}

/** PostgreSQL can't index much longer values. */
const id = z.string().min(1).max(200);
/** A time that PostgreSQL can't read would fail every entry. */
const time = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value))
  .refine(isLikelyTime);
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
/** The entries are checked one by one, so that a broken one costs only itself. */
const entriesSchema = z.object({ data: z.object({ data: z.array(z.unknown()) }) });
const profileSchema = z
  .object({ iccid: id, state: id, updateTime: time, iccidOrderList: z.array(id) })
  .transform(
    ({ iccid, state, updateTime, iccidOrderList }): StatusChange => ({
      orderNos: iccidOrderList,
      iccid,
      value: state,
      at: updateTime,
    }),
  );
const orderStatusSchema = z
  .object({
    orderNo: id,
    channelOrderNo: optionalText,
    iccid: id,
    orderStatus: id,
    statusChangeTime: time,
  })
  .transform(
    ({ orderNo, channelOrderNo, iccid, orderStatus, statusChangeTime }): StatusChange => ({
      orderNos: [orderNo],
      channelOrderNo,
      iccid,
      value: orderStatus,
      at: statusChangeTime,
    }),
  );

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
    private readonly adapters: ChannelAdapters,
    private readonly fetches: MarketplaceFetches,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('inbound.received', (eventId) => this.handle(eventId));
  }

  private async handle(eventId: string): Promise<void> {
    const event = await this.db.inboundEvent.findUnique({ where: { id: eventId } });
    if (!event || event.processedAt) return;
    const now = await this.clock.now(this.db);
    const age = now.getTime() - event.createdAt.getTime();
    let handled: Handled;
    try {
      handled =
        event.source === 'PROVIDER'
          ? await this.applyProviderEvent(event.payload)
          : this.readPush(event.source, event.payload);
    } catch (error) {
      if (age < GIVE_UP_AFTER_MS) throw error;
      this.logger.error(
        `Inbound event ${eventId} still fails after 24 hours, and is given up: ${reasonOf(error)}`,
      );
      return this.finish(eventId, now, ['GAVE_UP']);
    }

    const { errors, isEarly, toFetch } = handled;
    if (isEarly) {
      // The sweep brings it back until then.
      if (age < WAIT_FOR_ESIM_MS) return;
      errors.push('UNKNOWN_ESIM');
    }
    const unique = [...new Set(errors)];
    if (unique.length > 0) {
      this.logger.warn(`Inbound event ${eventId} could not be used: ${unique.join()}`);
    }
    await this.finish(eventId, now, unique, toFetch);
  }

  private async finish(
    eventId: string,
    processedAt: Date,
    errors: InboundError[],
    toFetch?: Handled['toFetch'],
  ): Promise<void> {
    await this.db.runInTransaction(async (tx) => {
      const { count } = await tx.inboundEvent.updateMany({
        where: { id: eventId, processedAt: null },
        data: { processedAt, error: errors.join() || null },
      });
      if (count === 0 || !toFetch) return;
      const { marketplace, kind, externalId } = toFetch;
      await this.fetches.request(tx, marketplace, kind, [externalId]);
    });
  }

  /** A push only says where to look: the order or refund itself is fetched from the marketplace. */
  private readPush(marketplace: Marketplace, payload: unknown): Handled {
    try {
      const { kind, externalId } = this.adapters.of(marketplace).parsePush(payload);
      if (kind === 'IGNORED') return { errors: ['UNKNOWN_EVENT_TYPE'] };
      return { errors: [], toFetch: { marketplace, kind, externalId } };
    } catch (error) {
      if (error instanceof MalformedPushError) return MALFORMED;
      throw error;
    }
  }

  private async applyProviderEvent(payload: unknown): Promise<Handled> {
    const event = eventSchema.safeParse(payload);
    if (!event.success) return MALFORMED;
    switch (event.data.data.eventType) {
      case 1:
        return this.applyResult(event.data.code, payload);
      case 4:
        return this.applyEntries(payload, profileSchema, (changes) =>
          this.statuses.applyProfileStates(changes),
        );
      case 5:
        return this.applyEntries(payload, orderStatusSchema, (changes) =>
          this.statuses.applyOrderStatuses(changes),
        );
      default:
        return { errors: ['UNKNOWN_EVENT_TYPE'] };
    }
  }

  private async applyEntries(
    payload: unknown,
    schema: z.ZodType<StatusChange>,
    apply: (changes: StatusChange[]) => Promise<Unapplied>,
  ): Promise<Handled> {
    const event = entriesSchema.safeParse(payload);
    if (!event.success) return MALFORMED;
    const entries = event.data.data.data;
    const changes = entries.flatMap((entry) => {
      const { success, data } = schema.safeParse(entry);
      return success ? [data] : [];
    });
    const { early, unknown } = await apply(changes);
    const errors: InboundError[] = [];
    const malformed = entries.length - changes.length;
    if (malformed > 0) errors.push(`MALFORMED_ENTRIES:${malformed}`);
    if (unknown > 0) errors.push('UNKNOWN_ESIM');
    return { errors, isEarly: early > 0 };
  }

  private async applyResult(code: string, payload: unknown): Promise<Handled> {
    const result = resultSchema.safeParse(payload);
    if (!result.success) return MALFORMED;
    const { idempotencyKey, orderInfo } = result.data.data;
    if (code !== SUCCESS) {
      const orderNo = orderInfo?.orderNo;
      return handledBy(await this.issues.apply({ idempotencyKey, code, orderNo }));
    }
    const issued = esimSchema.safeParse(payload);
    if (!issued.success) return MALFORMED;
    const esim = issued.data.data.orderInfo;
    return handledBy(await this.issues.apply({ idempotencyKey, code, esim }));
  }
}

const MALFORMED: Handled = { errors: ['MALFORMED'] };

const handledBy = ({ error }: { error?: ResultError }): Handled => ({
  errors: error ? [error] : [],
});

/** For the worker only: it needs the provider's settings. */
@Module({
  imports: [ClockModule, OutboxModule, FulfilmentModule, ChannelsModule],
  providers: [InboundHandler],
})
export class InboundModule {}
