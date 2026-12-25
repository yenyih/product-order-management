'use client';

import Link from 'next/link';
import { Time } from '@/components/values';
import type { Attention, Order, OrderAction } from '@/lib/endpoints/orders';
import { useCan } from '@/lib/permissions';
import { attentionText } from '@/lib/purchase-note';
import { AcknowledgeButton, ActionButtons, ORDER_ACTIONS } from './order-actions';

/** Actions on one item or eSIM. Their buttons are there, not here. */
const BELOW: Partial<Record<OrderAction, string>> = {
  identify: 'Choose the product at the item below.',
  'retry-purchase': 'Press “Buy again” at the eSIM below.',
  'record-credit': 'Record the credit at the purchase below.',
};

/** Everything that someone has to look at, with what can settle it. */
export function AttentionPanel({ order }: { order: Order }) {
  return (
    <section
      aria-labelledby="attention"
      className="divide-y divide-amber-200 rounded-lg border border-amber-300 bg-amber-50"
    >
      <h2 id="attention" className="px-4 py-3 text-base font-semibold">
        What to do
      </h2>
      {order.attention.map((attention) => (
        <AttentionItem key={attention.code} order={order} attention={attention} />
      ))}
    </section>
  );
}

function AttentionItem({ order, attention }: { order: Order; attention: Attention }) {
  const { code, facts, actions } = attention;
  const { title, explanation, asksFirst } = attentionText(order, attention);
  const canManage = useCan('orders.manage');
  const below = asksFirst ? [] : actions.flatMap((action) => BELOW[action] ?? []);
  // The one that is about this is among them, if it was not settled meanwhile.
  const openRefunds = SETTLED_BY_REFUND.has(code)
    ? order.refunds.filter(({ status }) => status !== 'REJECTED' && status !== 'WITHDRAWN')
    : [];
  return (
    <div className="space-y-2 px-4 py-3">
      <h3 className="font-semibold">{title}</h3>
      <p>{explanation}</p>
      {facts.length > 0 && (
        <p className="text-xs text-muted">
          Noticed <Time value={facts.at(-1)!.raisedAt} />
          {facts.length > 1 && `, ${facts.length} times`}
        </p>
      )}
      {below.map((text) => (
        <p key={text} className="font-medium">
          {text}
        </p>
      ))}
      {openRefunds.map(({ id }) => (
        <p key={id}>
          <Link href={`/refunds/${id}`} className="font-medium">
            Open the refund
          </Link>
        </p>
      ))}
      <div className="flex flex-wrap gap-2 empty:hidden">
        <ActionButtons
          order={order}
          actions={ORDER_ACTIONS.filter((name) => actions.includes(name))}
        />
        {actions.includes('acknowledge') && (
          <AcknowledgeButton order={order} attention={attention} />
        )}
      </div>
      {!canManage && actions.length === 0 && (
        <p className="text-muted">Operations or an admin settles this.</p>
      )}
    </div>
  );
}

const SETTLED_BY_REFUND = new Set<string>([
  'CANCELLED_AFTER_PURCHASE',
  'REFUND_NEEDS_UNIT',
  'ACTIVATED_AFTER_REFUND',
  'REFUND_CONFLICT',
]);
