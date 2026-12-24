import type { splitCatalogue } from '@esim/domain';

export type CreateResult =
  | { kind: 'ACCEPTED'; providerOrderNo: string }
  /** The outcome is unknown: send the same idempotencyKey again. */
  | { kind: 'RETRY'; reason: string }
  /**
   * The provider refused this request. A new purchase with a new key is safe, except after a
   * resend that followed an unknown outcome: look the order up first, as an earlier try may have
   * bought it.
   */
  | { kind: 'FAILED'; code: string };

/**
 * The only answers by which order/create refuses to sell: this request bought nothing. On a resend
 * after an unknown outcome an earlier try may have, so the caller must look the order up first.
 */
export const REFUSED_SUBCODES = ['4001', '4009', '4010', '4013', '5013'];

/** An order as the provider holds it. Its eSIM fields are missing until it has been issued. */
export interface ProviderOrder {
  orderNo: string;
  channelOrderNo: string;
  productCode?: string;
  orderStatus: string;
  profileStatus?: string;
  iccid?: string;
  imsi?: string;
  /** Secret: whoever has it can install the eSIM. Never log it. */
  qrCode?: string;
  /** Times are UTC, such as 2025-01-01T13:00:00Z. */
  latestActivationTime?: string;
  activatedStartTime?: string;
}

/** The provider's whole catalogue: the rows we can use, and those we can't. */
export type ProviderProductList = ReturnType<typeof splitCatalogue>;

/** Data in MB, as the provider's text. Day passes have no total or remainder. */
export type UsageResult =
  | { kind: 'OK'; usedMb: string; totalMb?: string; remainingMb?: string }
  | { kind: 'NOT_FOUND' }
  | { kind: 'NOT_SUPPORTED' }
  | { kind: 'CALCULATING' };

export interface ProviderProfile {
  iccid: string;
  state: string;
  eid?: string;
  installDevice?: string;
  installCount?: string;
  installTime?: string;
  updateTime?: string;
}

export type TerminateResult =
  | { kind: 'TERMINATED' }
  /** The card type can't be terminated. */
  | { kind: 'NOT_SUPPORTED' }
  /** The order's status doesn't allow it. */
  | { kind: 'NOT_ALLOWED' }
  /** The ICCID is not this order's. */
  | { kind: 'MISMATCH' };

/** A call that gave no usable answer. Its message holds no secrets. */
export class ProviderError extends Error {
  override name = 'ProviderError';

  constructor(
    method: string,
    readonly reason: string,
  ) {
    super(`${method}: ${reason}`);
  }
}
