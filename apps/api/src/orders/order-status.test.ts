import { describe, expect, it } from 'vitest';
import { addReason, deriveOrderStatus, type PaymentState, removeReason } from './order-status.js';
import type { OrderStatus, UnitStatus } from '../generated/prisma/client.js';

describe('deriveOrderStatus', () => {
  const table: [UnitStatus[], PaymentState, string | null, OrderStatus][] = [
    // Not paid
    [['PENDING', 'PENDING'], 'UNPAID', null, 'PENDING_PAYMENT'],
    [[], 'UNPAID', null, 'PENDING_PAYMENT'],
    // Paid: still buying or delivering
    [['PENDING'], 'PAID', null, 'PROCESSING'],
    [['PURCHASING', 'PENDING'], 'PAID', null, 'PROCESSING'],
    [['ISSUED', 'ISSUED'], 'PAID', null, 'PROCESSING'],
    [['ISSUED', 'REFUNDED'], 'PAID', null, 'PROCESSING'],
    [['ISSUED', 'CANCELLED'], 'PAID', null, 'PROCESSING'],
    // Paid: delivered
    [['DELIVERED', 'PENDING'], 'PAID', null, 'PARTIALLY_DELIVERED'],
    [['DELIVERED', 'ISSUED', 'REFUNDED'], 'PAID', null, 'PARTIALLY_DELIVERED'],
    [['DELIVERED', 'DELIVERED'], 'PAID', null, 'DELIVERED'],
    [['DELIVERED', 'REFUNDED'], 'PAID', null, 'DELIVERED'],
    [['DELIVERED', 'CANCELLED'], 'PAID', null, 'DELIVERED'],
    // Paid: ended without delivery
    [['REFUNDED', 'REFUNDED'], 'PAID', null, 'REFUNDED'],
    [['REFUNDED', 'CANCELLED'], 'PAID', null, 'REFUNDED'],
    [['CANCELLED', 'CANCELLED'], 'PAID', null, 'CANCELLED'],
    // Staff have to act
    [['FAILED', 'DELIVERED'], 'PAID', null, 'NEEDS_ATTENTION'],
    [[], 'PAID', null, 'NEEDS_ATTENTION'],
    [['DELIVERED'], 'PAID', 'UNKNOWN_SKU', 'NEEDS_ATTENTION'],
    [['PENDING'], 'UNPAID', 'UNKNOWN_SKU', 'NEEDS_ATTENTION'],
    [['CANCELLED'], 'CANCELLED', 'PAID_AFTER_CANCEL', 'NEEDS_ATTENTION'],
    // Cancelled
    [['CANCELLED', 'CANCELLED'], 'CANCELLED', null, 'CANCELLED'],
    [[], 'CANCELLED', null, 'CANCELLED'],
    [['DELIVERED', 'CANCELLED'], 'CANCELLED', null, 'CANCELLED'],
  ];

  it.each(table)('%j, %s, reason %s: %s', (units, paymentState, reason, status) => {
    expect(deriveOrderStatus(units, paymentState, reason)).toBe(status);
  });
});

it('adds a reason to earlier ones, once', () => {
  expect(addReason(null, 'UNKNOWN_SKU')).toBe('UNKNOWN_SKU');
  expect(addReason('UNKNOWN_SKU', 'ORDER_CHANGED')).toBe('UNKNOWN_SKU,ORDER_CHANGED');
  expect(addReason('UNKNOWN_SKU,ORDER_CHANGED', 'UNKNOWN_SKU')).toBe('UNKNOWN_SKU,ORDER_CHANGED');
});

it('removes one reason and keeps the others', () => {
  expect(removeReason('UNKNOWN_SKU,ORDER_CHANGED', 'UNKNOWN_SKU')).toBe('ORDER_CHANGED');
  expect(removeReason('UNKNOWN_SKU', 'UNKNOWN_SKU')).toBeNull();
  expect(removeReason(null, 'UNKNOWN_SKU')).toBeNull();
});
