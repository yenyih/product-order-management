import { type Channel, toText } from '@esim/domain';
import { HttpStatus, Injectable } from '@nestjs/common';
import { can } from '../auth/permissions.js';
import { PrismaService } from '../db/prisma.service.js';
import { itemFinanceView, orderFinanceView } from '../finance/finance-view.js';
import { type OrderStatus, Prisma, type Role } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import { encodeCursor, type Page, pageOf, type TimeCursor } from '../http/paging.js';
import { terminationOf } from '../refunds/refund-rules.js';
import { attentionOf } from './attention.js';
import {
  hasRefund,
  isSpareEsim,
  itemActions,
  ORDER_STATE,
  type OrderAction,
  orderActions,
  permissionOf,
  refundLineOf,
  unitActions,
} from './order-rules.js';
import { type AttentionReason, reasonsOf } from './order-status.js';

export interface OrderFilters {
  channel?: Channel;
  status?: OrderStatus;
  attention?: AttentionReason;
  from?: Date;
  /** Not included. */
  to?: Date;
  orderNumber?: string;
  buyerEmail?: string;
  cursor?: TimeCursor;
  limit: number;
}

interface OrderRow {
  id: string;
  channel: Channel;
  orderNumber: string;
  status: OrderStatus;
  attentionReason: string | null;
  buyerName: string | null;
  grossMyr: string;
  orderedAt: Date;
  paidAt: Date | null;
  cancelledAt: Date | null;
}

const CHANNELS: Channel[] = ['WEBSITE', 'SHOPEE', 'LAZADA'];

/** What an order's page shows. Never `qrCode` or `iccid`: whoever has those has the eSIM. */
const detailSelect = (withCosts: boolean) =>
  ({
    ...ORDER_STATE,
    status: true,
    buyerName: true,
    grossMyr: true,
    usdMyrRate: withCosts,
    orderedAt: true,
    channelConfirmedAt: true,
    attention: {
      orderBy: [{ acknowledgedAt: 'desc' }, { id: 'asc' }],
      select: {
        id: true,
        code: true,
        createdAt: true,
        acknowledgedAt: true,
        acknowledgedBy: { select: { id: true, name: true } },
      },
    },
    items: {
      ...ORDER_STATE.items,
      select: {
        ...ORDER_STATE.items.select,
        externalLineId: true,
        titleSnapshot: true,
        unitPriceMyr: true,
        priceIsEstimate: true,
        quantity: true,
        cancelledQuantity: true,
        product: { select: { productCode: true } },
        units: {
          ...ORDER_STATE.items.select.units,
          select: {
            ...ORDER_STATE.items.select.units.select,
            unitIndex: true,
            deliveredAt: true,
            purchases: {
              orderBy: { attemptNo: 'desc' },
              select: {
                ...ORDER_STATE.items.select.units.select.purchases.select,
                providerOrderNo: true,
                failureCode: true,
                sendCount: true,
                submittedAt: true,
                lastSentAt: true,
                resolvedAt: true,
                costUsd: true,
              },
            },
            deliveries: {
              orderBy: { id: 'desc' },
              select: {
                id: true,
                medium: true,
                status: true,
                error: true,
                sentAt: true,
                createdAt: true,
              },
            },
          },
        },
      },
    },
  }) satisfies Prisma.OrderSelect;

const refundView = (line: ReturnType<typeof refundLineOf>) => ({
  refundId: line?.refundId ?? null,
  /** Whether its eSIM could be ended at the provider. */
  termination: line ? terminationOf(line) : null,
});

/** What staff see of orders. */
@Injectable()
export class OrderLists {
  constructor(private readonly db: PrismaService) {}

  /** The newest first. */
  async list(filters: OrderFilters) {
    const { channel, status, attention, from, to, orderNumber, buyerEmail, cursor, limit } = filters;
    // One number can exist on every channel. Naming them all lets the unique index find it.
    const channels = channel ? [channel] : orderNumber ? CHANNELS : null;
    const conditions = [
      Prisma.sql`true`,
      ...(channels?.length === 1 ? [Prisma.sql`o.channel = ${channel}::"Channel"`] : []),
      ...(channels && channels.length > 1
        ? [Prisma.sql`o.channel = ANY(${channels}::"Channel"[])`]
        : []),
      ...(orderNumber ? [Prisma.sql`o."externalOrderId" = ${orderNumber}`] : []),
      ...(status ? [Prisma.sql`o.status = ${status}::"OrderStatus"`] : []),
      // An order with any code has this status, and those have an index.
      ...(attention
        ? [
            Prisma.sql`o.status = 'NEEDS_ATTENTION'
              AND ${attention} = ANY(string_to_array(o."attentionReason", ','))`,
          ]
        : []),
      ...(from ? [Prisma.sql`o."orderedAt" >= ${from}::timestamptz`] : []),
      ...(to ? [Prisma.sql`o."orderedAt" < ${to}::timestamptz`] : []),
      // As in the index on this expression.
      ...(buyerEmail
        ? [Prisma.sql`lower(COALESCE(o."correctedEmail", o."buyerEmail")) = lower(${buyerEmail})`]
        : []),
      ...(cursor
        ? [Prisma.sql`(o."orderedAt", o.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`]
        : []),
    ];
    const rows = await this.db.$queryRaw<OrderRow[]>`
      SELECT o.id, o.channel::text AS channel, o."externalOrderId" AS "orderNumber",
             o.status::text AS status, o."attentionReason", o."buyerName",
             o."grossMyr"::text AS "grossMyr", o."orderedAt", o."paidAt", o."cancelledAt"
      FROM "Order" o WHERE ${Prisma.join(conditions, ' AND ')}
      ORDER BY o."orderedAt" DESC, o.id DESC LIMIT ${limit + 1}`;
    const page = pageOf(rows, limit, (last) => encodeCursor({ at: last.orderedAt, id: last.id }));
    const items = page.items.map(({ attentionReason, ...order }) => ({
      ...order,
      attention: reasonsOf(attentionReason),
    }));
    return { ...page, items } satisfies Page<unknown>;
  }

  /** `role` decides about costs, and which actions are named. */
  async detail(orderId: string, role: Role) {
    const withCosts = can(role, 'profit.view');
    const mayRecordCredit = can(role, 'refunds.record_credit');
    const order = await this.db.order.findUnique({
      where: { id: orderId },
      select: detailSelect(withCosts),
    });
    if (!order) {
      throw new ApiError(HttpStatus.NOT_FOUND, {
        code: 'ORDER_NOT_FOUND',
        message: 'No such order',
      });
    }
    // Not even as empty fields for those who may not see it.
    const finances = withCosts
      ? await this.db.orderItemFinance.findMany({ where: { orderId }, orderBy: { orderItemId: 'asc' } })
      : null;
    const allowed = (actions: OrderAction[]) =>
      actions.filter((action) => can(role, permissionOf(action)));
    return {
      id: order.id,
      channel: order.channel,
      orderNumber: order.externalOrderId,
      status: order.status,
      buyerName: order.buyerName,
      buyerEmail: order.correctedEmail ?? order.buyerEmail,
      grossMyr: toText(order.grossMyr),
      ...(finances && {
        usdMyrRate: order.usdMyrRate.toString(),
        finance: orderFinanceView(finances, order.usdMyrRate),
      }),
      orderedAt: order.orderedAt,
      paidAt: order.paidAt,
      cancelledAt: order.cancelledAt,
      channelConfirmedAt: order.channelConfirmedAt,
      hasRefund: hasRefund(order),
      refunds: order.refunds.map(({ id, status }) => ({ id, status })),
      attention: attentionOf(order, order.attention).map((each) => ({
        ...each,
        actions: allowed(each.actions),
      })),
      acknowledged: order.attention
        .filter((fact) => fact.acknowledgedAt !== null)
        .map((fact) => ({ code: fact.code, by: fact.acknowledgedBy, at: fact.acknowledgedAt })),
      actions: allowed(orderActions(order)),
      items: order.items.map((item) => ({
        id: item.id,
        lineId: item.externalLineId,
        sku: item.sku,
        productId: item.productId,
        productCode: item.product?.productCode ?? null,
        title: item.titleSnapshot,
        unitPriceMyr: toText(item.unitPriceMyr),
        priceIsEstimate: item.priceIsEstimate,
        quantity: item.quantity,
        cancelledQuantity: item.cancelledQuantity,
        cancelledAt: item.cancelledAt,
        ...(finances && {
          finance: itemFinanceView(finances.find(({ orderItemId }) => orderItemId === item.id)),
        }),
        actions: allowed(itemActions(order, item)),
        units: item.units.map((unit) => ({
          id: unit.id,
          number: unit.unitIndex,
          status: unit.status,
          isOnHold: unit.deliveryHold,
          deliveredAt: unit.deliveredAt,
          actions: allowed(unitActions(order, unit)),
          ...refundView(refundLineOf(order, unit)),
          purchases: unit.purchases.map(({ costUsd, providerCreditUsd, ...purchase }) => {
            const isSpare = mayRecordCredit && isSpareEsim(order, unit, purchase);
            return {
              ...purchase,
              canRecordCredit: isSpare,
              ...((withCosts || isSpare) && {
                costUsd: toText(costUsd),
                providerCreditUsd: providerCreditUsd && toText(providerCreditUsd),
              }),
            };
          }),
          deliveries: unit.deliveries,
        })),
      })),
    };
  }
}
