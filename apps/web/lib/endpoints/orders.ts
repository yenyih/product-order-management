import { apiPost, withQuery } from '../api.ts';

export type Channel = 'WEBSITE' | 'SHOPEE' | 'LAZADA';
export type OrderStatus =
  | 'PENDING_PAYMENT'
  | 'PROCESSING'
  | 'PARTIALLY_DELIVERED'
  | 'DELIVERED'
  | 'NEEDS_ATTENTION'
  | 'CANCELLED'
  | 'REFUNDED';
export type UnitStatus =
  'PENDING' | 'PURCHASING' | 'ISSUED' | 'DELIVERED' | 'FAILED' | 'CANCELLED' | 'REFUNDED';
export type PurchaseStatus =
  'CREATED' | 'SUBMITTED' | 'SUCCEEDED' | 'FAILED' | 'SURPLUS' | 'CANCELLED';
export type RefundStatus =
  'REQUESTED' | 'APPROVED' | 'BUYER_REFUNDED' | 'CLOSED' | 'REJECTED' | 'WITHDRAWN';
export type FinanceState = 'ESTIMATED' | 'FINAL';

export type AttentionCode =
  | 'UNKNOWN_SKU'
  | 'ORDER_CHANGED'
  | 'CANCELLED_AFTER_PURCHASE'
  | 'PAID_AFTER_CANCEL'
  | 'PURCHASE_FAILED'
  | 'LATE_PURCHASE'
  | 'SURPLUS_ESIM'
  | 'BOUGHT_FOR_ENDED_UNIT'
  | 'ESIM_CONFLICT'
  | 'PURCHASE_DELAYED'
  | 'NO_BUYER_EMAIL'
  | 'FIRST_SEEN_LATE'
  | 'CONFIRM_FAILED'
  | 'DELIVERY_FAILED'
  | 'REFUND_NEEDS_UNIT'
  | 'ACTIVATED_AFTER_REFUND'
  | 'REFUND_CONFLICT';

export type OrderAction =
  | 'retry-purchase'
  | 'buy-held-units'
  | 'close-held-units'
  | 'identify'
  | 'resend-delivery'
  | 'buyer-email'
  | 'page-link'
  | 'new-page-link'
  | 'mark-sent'
  | 'retry-confirmation'
  | 'record-credit'
  | 'acknowledge';

export interface Person {
  id: string;
  name: string;
}

export interface OrderRow {
  id: string;
  channel: Channel;
  orderNumber: string;
  status: OrderStatus;
  attention: AttentionCode[];
  buyerName: string | null;
  grossMyr: string;
  orderedAt: string;
  paidAt: string | null;
  cancelledAt: string | null;
}

export interface OrderFilters {
  channel?: string;
  status?: string;
  attention?: string;
  /** ISO times. `to` isn't included. */
  from?: string;
  to?: string;
  orderNumber?: string;
  buyerEmail?: string;
  cursor?: string;
}

export const ordersPath = (filters: OrderFilters) => withQuery('/admin/orders', { ...filters });

export interface Attention {
  code: AttentionCode;
  explanation: string;
  facts: { id: string; raisedAt: string }[];
  actions: OrderAction[];
}

/** How ending a refunded eSIM at the provider went. */
export interface Termination {
  result: string | null;
  error: string | null;
  isOpen: boolean;
}

/** Costs are only there for those who may see them. */
export interface Purchase {
  id: string;
  status: PurchaseStatus;
  attemptNo: number;
  channelOrderNo: string;
  providerOrderNo: string | null;
  failureCode: string | null;
  sendCount: number;
  submittedAt: string | null;
  lastSentAt: string | null;
  resolvedAt: string | null;
  boughtLateAt: string | null;
  canRecordCredit: boolean;
  costUsd?: string;
  providerCreditUsd?: string | null;
}

export interface Delivery {
  id: string;
  medium: 'EMAIL' | 'STAFF_LINK' | 'CHAT';
  status: 'PENDING' | 'SENT' | 'FAILED';
  error: string | null;
  sentAt: string | null;
  createdAt: string;
}

export interface Unit {
  id: string;
  number: number;
  status: UnitStatus;
  isOnHold: boolean;
  deliveredAt: string | null;
  actions: OrderAction[];
  refundId: string | null;
  termination: Termination | null;
  purchases: Purchase[];
  deliveries: Delivery[];
}

interface Amounts {
  earnedMyr: string;
  costMyr: string;
  providerCreditMyr: string;
  buyerRefundMyr: string;
  profitMyr: string;
  state: FinanceState;
}

export interface OrderFinance extends Amounts {
  computedAt: string;
  sources: {
    earned:
      | { from: 'PAYMENT' | 'ESTIMATE'; feePct: string }
      | { from: 'SETTLEMENT'; readAt: string | null };
    cost: { from: 'PURCHASES'; usdMyrRate: string };
    providerCredit: { from: 'PROVIDER_CREDITS'; usdMyrRate: string };
    buyerRefund: { from: 'REFUNDS'; isSubtracted: boolean };
    profit: { from: 'EARNED_MINUS_COST_PLUS_CREDIT' };
  };
  waitsFor: { code: string; explanation: string }[];
}

export interface Item {
  id: string;
  lineId: string;
  sku: string;
  productId: string | null;
  productCode: string | null;
  title: string;
  unitPriceMyr: string;
  priceIsEstimate: boolean;
  quantity: number;
  /** How many of them were cancelled while the others go on. */
  cancelledQuantity: number;
  cancelledAt: string | null;
  finance?: Amounts | null;
  actions: OrderAction[];
  units: Unit[];
}

export interface Order {
  id: string;
  channel: Channel;
  orderNumber: string;
  status: OrderStatus;
  buyerName: string | null;
  buyerEmail: string | null;
  grossMyr: string;
  /** Both only with profit.view. `finance` is null while nothing is calculated. */
  usdMyrRate?: string;
  finance?: OrderFinance | null;
  orderedAt: string;
  paidAt: string | null;
  cancelledAt: string | null;
  channelConfirmedAt: string | null;
  hasRefund: boolean;
  refunds: { id: string; status: RefundStatus }[];
  attention: Attention[];
  acknowledged: { code: AttentionCode; by: Person | null; at: string }[];
  actions: OrderAction[];
  items: Item[];
}

export const orderPath = (id: string) => `/admin/orders/${id}`;

/** What staff can do with an order. Each needs its action in `actions`. */
export const orderCalls = (id: string) => {
  const call = <T = void>(action: OrderAction, body?: object) =>
    apiPost<T>(`${orderPath(id)}/${action}`, body);
  return {
    buyHeldUnits: () => call<{ purchaseIds: string[] }>('buy-held-units'),
    closeHeldUnits: (reason: string, factIds: string[]) =>
      call<{ unitIds: string[] }>('close-held-units', { reason, factIds }),
    identify: (itemId: string, productId: string) =>
      apiPost<{ unitIds: string[]; purchaseIds: string[] }>(
        `${orderPath(id)}/items/${itemId}/identify`,
        { productId },
      ),
    resendDelivery: () => call('resend-delivery'),
    changeEmail: (email: string) =>
      call<{ changed: boolean; unitsToSend: number; linkEnded: boolean }>('buyer-email', { email }),
    pageLink: () => call<{ url: string }>('page-link'),
    /** Ends the one before. */
    newPageLink: () => call<{ url: string; unitsToSend: number }>('new-page-link'),
    markSent: () => call<{ unitIds: string[] }>('mark-sent'),
    retryConfirmation: () => call('retry-confirmation'),
    acknowledge: (codes: { code: AttentionCode; factIds: string[] }[]) =>
      call('acknowledge', { codes }),
  };
};

export const retryPurchase = (unitId: string) =>
  apiPost<{ purchaseId: string }>(`/admin/units/${unitId}/retry-purchase`);
export const recordSpareCredit = (purchaseId: string, amountUsd: string) =>
  apiPost(`/admin/purchases/${purchaseId}/credit`, { amountUsd });
