import { apiPost, withQuery } from '../api.ts';
import type { Channel, Person, RefundStatus, Termination, UnitStatus } from './orders.ts';

export interface RefundRow {
  id: string;
  orderId: string;
  orderNumber: string;
  channel: Channel;
  status: RefundStatus;
  requestedAt: string;
  units: number;
  buyerRefundMyr: string | null;
  needsUnit: boolean;
  waitsForCredit: boolean;
}

export interface RefundFilters {
  status?: string;
  channel?: string;
  orderNumber?: string;
  /** "true" for refunds that whoever asks can do something about. */
  needsMe?: string;
  cursor?: string;
}

export const refundsPath = (filters: RefundFilters) => withQuery('/admin/refunds', { ...filters });

export type RefundAction =
  'approve' | 'reject' | 'check-usage' | 'buyer-refunded' | 'confirm-units';
export type Usage = 'NOT_ACTIVATED' | 'USED' | 'UNKNOWN';
export type CreditStatus = 'NOT_NEEDED' | 'PENDING' | 'RECORDED';

export interface RefundLine {
  id: string;
  /** False once the refund was rejected or withdrawn. */
  active: boolean;
  item: { id: string; lineId: string; sku: string; title: string };
  /** Null until staff confirm which one it is. */
  unit: { id: string; number: number; status: UnitStatus } | null;
  paidMyr: string;
  buyerRefundMyr: string | null;
  suggestedRefundMyr: string | null;
  usage: {
    isIssued: boolean;
    atRequest: Usage;
    checkedAt: string | null;
    profileState: string | null;
    usedMb: string | null;
    totalMb: string | null;
  };
  termination: Termination;
  creditStatus: CreditStatus;
  /** Both are only there for those who may see costs. */
  costUsd?: string | null;
  providerCreditUsd?: string | null;
  canRecordCredit: boolean;
}

export interface UnitToConfirm {
  id: string;
  number: number;
  status: UnitStatus;
  profileState: string | null;
  activatedAt: string | null;
}

export interface UnitsToConfirm {
  itemId: string;
  /** How many of the units the refund is about. */
  count: number;
  units: UnitToConfirm[];
  suggestedUnitIds: string[];
}

export interface RefundActionState {
  action: RefundAction;
  isAllowed: boolean;
  refusal: { code: string; message: string } | null;
}

export interface Refund {
  id: string;
  orderId: string;
  orderNumber: string;
  channel: Channel;
  externalRefundId: string | null;
  status: RefundStatus;
  reason: string;
  rejectionReason: string | null;
  requestedAt: string;
  decidedAt: string | null;
  decidedBy: Person | null;
  buyerRefundedAt: string | null;
  buyerRefundedBy: Person | null;
  paymentReference: string | null;
  buyerRefundMyr: string;
  actions: RefundActionState[];
  lines: RefundLine[];
  unitsToConfirm: UnitsToConfirm[];
}

export const refundPath = (id: string) => `/admin/refunds/${id}`;

export const refundCalls = (id: string) => ({
  approve: (lines: { unitId: string; buyerRefundMyr: string }[], usageUnknown: boolean) =>
    apiPost<unknown>(`${refundPath(id)}/approve`, { lines, usageUnknown }),
  reject: (reason: string) => apiPost<unknown>(`${refundPath(id)}/reject`, { reason }),
  checkUsage: () => apiPost<Refund>(`${refundPath(id)}/check-usage`),
  markBuyerRefunded: (paymentReference: string) =>
    apiPost<unknown>(`${refundPath(id)}/buyer-refunded`, { paymentReference }),
  confirmUnits: (unitIds: string[]) =>
    apiPost<unknown>(`${refundPath(id)}/confirm-units`, { unitIds }),
});

export const recordCredit = (lineId: string, amountUsd: string) =>
  apiPost<unknown>(`/admin/refund-lines/${lineId}/credit`, { amountUsd });
