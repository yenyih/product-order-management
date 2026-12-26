import { describe, expect, it } from 'vitest';
import type { Order, Unit } from './endpoints/orders.ts';
import { isOnItsWay } from './on-its-way.ts';

const unit = (state: object = {}) => ({
  status: 'DELIVERED',
  isOnHold: false,
  termination: null,
  purchases: [{ status: 'SUCCEEDED', boughtLateAt: null }],
  deliveries: [],
  ...state,
});

const order = ({ units = [unit()], ...state }: Record<string, unknown> = {}) =>
  ({
    channel: 'WEBSITE',
    status: 'DELIVERED',
    paidAt: '2026-12-25T00:00:00Z',
    cancelledAt: null,
    channelConfirmedAt: null,
    attention: [],
    items: [{ quantity: (units as Unit[]).length, cancelledQuantity: 0, cancelledAt: null, units }],
    ...state,
  }) as unknown as Order;

const figures = (...waitsFor: string[]) => ({ waitsFor: waitsFor.map((code) => ({ code })) });
const lazada = (state: object = {}) => order({ channel: 'LAZADA', ...state });
const bought = (status: string) => [{ status, boughtLateAt: null }];
const attention = (code: string) => [{ code }];

const pending = (state: string, purchase: string, isOnHold = false) =>
  unit({ status: state, isOnHold, purchases: bought(purchase) });
const one = (state: object) => order({ units: [unit(state)] });
const failed = () => order({ units: [pending('FAILED', 'FAILED')], finance: figures('UNIT_OPEN') });
const held = () =>
  order({
    status: 'PROCESSING',
    units: [unit({ status: 'PENDING', isOnHold: true, purchases: [] })],
  });
const unpaid = () => order({ status: 'PENDING_PAYMENT', paidAt: null, finance: null, units: [] });
const short = () => lazada({ items: [{ quantity: 2, cancelledQuantity: 0, cancelledAt: null, units: [unit()] }] });
const toSend = (code: string) =>
  order({ units: [unit({ status: 'ISSUED' })], attention: attention(code) });

describe('whether something is on its way', () => {
  it.each([
    ['a purchase not sent yet', one({ status: 'PENDING', purchases: bought('CREATED') })],
    ['a purchase without an answer', one({ status: 'PURCHASING', purchases: bought('SUBMITTED') })],
    ['a second purchase', one({ purchases: bought('SUBMITTED') })],
    ['an eSIM to send', one({ status: 'ISSUED' })],
    ['a message being sent', one({ deliveries: [{ status: 'PENDING' }] })],
    ['an ending of an eSIM', one({ termination: { isOpen: true } })],
    ['telling the marketplace', lazada()],
    [
      'telling it about what is left of a line',
      lazada({ items: [{ quantity: 2, cancelledQuantity: 1, cancelledAt: null, units: [unit()] }] }),
    ],
    ['the first figures', order({ finance: null })],
    ['figures from before the delivery', order({ finance: figures('UNIT_OPEN') })],
    ['figures from before the outcome', order({ finance: figures('PURCHASE_OPEN') })],
  ])('%s', (_, waiting) => expect(isOnItsWay(waiting)).toBe(true));

  it.each([
    ['all is delivered', order({ finance: figures() })],
    ['costs are not shown', order()],
    ['nothing is paid', unpaid()],
    ['an eSIM is held', held()],
    ['a held purchase waits', order({ units: [pending('PENDING', 'CREATED', true)] })],
    ['a purchase failed', failed()],
    ['staff send the link', toSend('NO_BUYER_EMAIL')],
    ['sending was given up', toSend('DELIVERY_FAILED')],
    ['the marketplace knows', lazada({ channelConfirmedAt: '2026-12-25T00:00:00Z' })],
    ['telling it was given up', lazada({ attention: attention('CONFIRM_FAILED') })],
    ['a unit is missing', short()],
    ['the settlement is awaited', order({ finance: figures('SETTLEMENT_NOT_FINAL') })],
  ])('not when %s', (_, settled) => expect(isOnItsWay(settled)).toBe(false));
});
