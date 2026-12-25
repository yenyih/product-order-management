import { type Channel, money, toText } from '@esim/domain';
import { HttpStatus, Injectable } from '@nestjs/common';
import { can } from '../auth/permissions.js';
import { Clock } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import { Prisma, type RefundStatus, type Role } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import type { Refusal } from '../http/refusal.js';
import { encodeCursor, type Page, pageOf, type TimeCursor } from '../http/paging.js';
import { issuedPurchase, type LineState, readRefundOrder, type RefundOrder } from './refund-order.js';
import {
  freeUnits,
  itemOf,
  REFUND_PERMISSIONS,
  type RefundAction,
  refundRefusals,
  refuseLineCredit,
  suggestFor,
  terminationOf,
  unitOf,
} from './refund-rules.js';

export interface RefundFilters {
  status?: RefundStatus;
  channel?: Channel;
  orderNumber?: string;
  /** Only refunds with something to do for whoever asks. */
  needsMe: boolean;
  cursor?: TimeCursor;
  limit: number;
}

interface RefundRow {
  id: string;
  orderId: string;
  orderNumber: string;
  channel: Channel;
  status: RefundStatus;
  requestedAt: Date;
  units: number;
  buyerRefundMyr: string | null;
  needsUnit: boolean;
  waitsForCredit: boolean;
}

const NOT_PERMITTED: Refusal = { code: 'FORBIDDEN', message: 'Your role may not do this' };

/** Whether some of the refund's lines that count fit `condition`. */
const hasLine = (condition: Prisma.Sql) => Prisma.sql`EXISTS (
  SELECT 1 FROM "RefundLine" l WHERE l."refundId" = r.id AND l.active AND ${condition})`;
const NEEDS_UNIT = hasLine(Prisma.sql`l."unitId" IS NULL`);
const WAITS_FOR_CREDIT = hasLine(
  Prisma.sql`l."appliedAt" IS NOT NULL AND l."creditStatus" = 'PENDING'`,
);
/** Not while the provider's answer is open: then there is nothing to credit yet. */
const CAN_RECORD_CREDIT = hasLine(
  Prisma.sql`l."appliedAt" IS NOT NULL AND l."creditStatus" = 'PENDING' AND EXISTS (
    SELECT 1 FROM "EsimPurchase" p WHERE p."unitId" = l."unitId" AND p.status = 'SUCCEEDED')`,
);

/** What someone with this role can do about a refund `r`. */
function needs(role: Role): Prisma.Sql {
  const parts = [
    ...(can(role, 'refunds.approve')
      ? [
          Prisma.sql`(r.status = 'REQUESTED'
            AND (r.channel = 'WEBSITE' OR r."externalRefundId" IS NULL))`,
        ]
      : []),
    ...(can(role, 'refunds.confirm_unit') ? [NEEDS_UNIT] : []),
    ...(can(role, 'refunds.record_credit')
      ? [Prisma.sql`r.status = 'APPROVED'`, CAN_RECORD_CREDIT]
      : []),
  ];
  return parts.length === 0 ? Prisma.sql`false` : Prisma.sql`(${Prisma.join(parts, ' OR ')})`;
}

/** The refunds `r` that need someone with this role. */
export const refundsThatNeed = (role: Role): Prisma.Sql =>
  // As in the partial index: nothing is left to do about the others.
  Prisma.sql`r.status IN ('REQUESTED', 'APPROVED', 'BUYER_REFUNDED') AND ${needs(role)}`;

/** What staff see of refunds. */
@Injectable()
export class RefundLists {
  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
  ) {}

  /** The newest first. */
  async list(filters: RefundFilters, role: Role): Promise<Page<RefundRow>> {
    const { status, channel, orderNumber, needsMe, cursor, limit } = filters;
    const conditions = [
      Prisma.sql`true`,
      ...(status ? [Prisma.sql`r.status = ${status}::"RefundStatus"`] : []),
      ...(channel ? [Prisma.sql`r.channel = ${channel}::"Channel"`] : []),
      // Naming every channel lets the unique index on orders find the number.
      ...(orderNumber
        ? [
            Prisma.sql`r."orderId" = ANY(ARRAY(
              SELECT id FROM "Order" WHERE "externalOrderId" = ${orderNumber}
                AND channel = ANY(enum_range(NULL::"Channel"))))`,
          ]
        : []),
      ...(needsMe ? [refundsThatNeed(role)] : []),
      ...(cursor
        ? [Prisma.sql`(r."requestedAt", r.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`]
        : []),
    ];
    const rows = await this.db.$queryRaw<RefundRow[]>`
      SELECT r.id, r."orderId", o."externalOrderId" AS "orderNumber", r.channel::text AS channel,
             r.status::text AS status, r."requestedAt",
             -- Lines that are off only count if all are, as others may have replaced them.
             (SELECT COALESCE(NULLIF(count(*) FILTER (WHERE l.active), 0), count(*))::int
              FROM "RefundLine" l WHERE l."refundId" = r.id) AS units,
             (SELECT sum(l."buyerRefundMyr")::text FROM "RefundLine" l
              WHERE l."refundId" = r.id AND l.active) AS "buyerRefundMyr",
             ${NEEDS_UNIT} AS "needsUnit", ${WAITS_FOR_CREDIT} AS "waitsForCredit"
      FROM "Refund" r JOIN "Order" o ON o.id = r."orderId"
      WHERE ${Prisma.join(conditions, ' AND ')}
      ORDER BY r."requestedAt" DESC, r.id DESC LIMIT ${limit + 1}`;
    return pageOf(rows, limit, (last) => encodeCursor({ at: last.requestedAt, id: last.id }));
  }

  /** `role` decides about costs, and which actions are allowed. */
  async detail(refundId: string, role: Role) {
    const refund = await this.db.refund.findUnique({
      where: { id: refundId },
      include: {
        decidedBy: { select: { id: true, name: true } },
        buyerRefundedBy: { select: { id: true, name: true } },
      },
    });
    const order = refund && (await readRefundOrder(this.db, refund.orderId));
    const state = order?.refunds.find(({ id }) => id === refundId);
    if (!refund || !order || !state) {
      throw new ApiError(HttpStatus.NOT_FOUND, {
        code: 'REFUND_NOT_FOUND',
        message: 'No such refund',
      });
    }
    const refusals = refundRefusals(order, state, await this.clock.now(this.db));
    const lines = order.lines.filter((line) => line.refundId === refundId);
    const total = lines
      .filter((line) => line.active && line.buyerRefundMyr !== null)
      .reduce((sum, line) => sum.plus(money(line.buyerRefundMyr!)), money('0'));
    return {
      id: refund.id,
      orderId: order.id,
      orderNumber: order.externalOrderId,
      channel: order.channel,
      externalRefundId: refund.externalRefundId,
      status: refund.status,
      reason: refund.reason,
      rejectionReason: refund.rejectionReason,
      requestedAt: refund.requestedAt,
      decidedAt: refund.decidedAt,
      decidedBy: refund.decidedBy,
      buyerRefundedAt: refund.buyerRefundedAt,
      buyerRefundedBy: refund.buyerRefundedBy,
      paymentReference: refund.paymentReference,
      buyerRefundMyr: toText(total),
      actions: (Object.keys(refusals) as RefundAction[]).map((action) => {
        const refusal = can(role, REFUND_PERMISSIONS[action]) ? refusals[action] : NOT_PERMITTED;
        return { action, isAllowed: refusal === null, refusal };
      }),
      lines: lines.map((line) => lineView(order, line, role)),
      unitsToConfirm: unitsToConfirm(order, lines),
    };
  }
}

function lineView(order: RefundOrder, line: LineState, role: Role) {
  const item = itemOf(order, line);
  const unit = unitOf(order, line);
  const purchase = unit && issuedPurchase(unit);
  const mayRecord = can(role, 'refunds.record_credit');
  // The credit says about as much as the cost.
  const seesCosts = mayRecord || can(role, 'profit.view');
  const isFull = !purchase || line.usageAtRequest === 'NOT_ACTIVATED';
  return {
    id: line.id,
    active: line.active,
    item: { id: item.id, lineId: item.externalLineId, sku: item.sku, title: item.title },
    unit: unit ? { id: unit.id, number: unit.unitIndex, status: unit.status } : null,
    paidMyr: item.unitPriceMyr,
    buyerRefundMyr: line.buyerRefundMyr,
    /** Null after use, as staff then weigh how much of it is left. */
    suggestedRefundMyr: isFull ? item.unitPriceMyr : null,
    usage: {
      isIssued: purchase !== undefined,
      atRequest: line.usageAtRequest,
      checkedAt: line.usageCheckedAt,
      profileState: line.profileState,
      usedMb: line.usedMb,
      totalMb: line.totalMb,
    },
    termination: terminationOf(line),
    creditStatus: line.creditStatus,
    ...(seesCosts && {
      costUsd: purchase?.costUsd ?? null,
      providerCreditUsd: line.providerCreditUsd,
    }),
    canRecordCredit: mayRecord && refuseLineCredit(order, line) === null,
  };
}

/** For each item with open lines: its units that may be meant, and the likeliest of them. */
function unitsToConfirm(order: RefundOrder, lines: LineState[]) {
  const open = lines.filter((line) => line.active && line.unitId === null);
  return [...new Set(open.map(({ orderItemId }) => orderItemId))].map((itemId) => {
    const count = open.filter((line) => line.orderItemId === itemId).length;
    const units = freeUnits(order, itemId);
    return {
      itemId,
      count,
      units: units.map((unit) => ({
        id: unit.id,
        number: unit.unitIndex,
        status: unit.status,
        profileState: issuedPurchase(unit)?.profileState ?? null,
        activatedAt: issuedPurchase(unit)?.activatedAt ?? null,
      })),
      suggestedUnitIds: suggestFor(units, count),
    };
  });
}
