'use client';

import Link from 'next/link';
import { ActionArea } from '@/components/actions';
import { OpenCodes } from '@/components/error-note';
import { Loaded } from '@/components/loaded';
import { LookAgain } from '@/components/look-again';
import { Facts, PageHead, Panel } from '@/components/panel';
import { Money, StatusBadge, Time } from '@/components/values';
import { attentionTitle, channelName, ORDER_STATUS, REFUND_STATUS } from '@/lib/codes';
import { type Order, orderPath } from '@/lib/endpoints/orders';
import { isOnItsWay } from '@/lib/on-its-way';
import { codesOf } from '@/lib/purchase-note';
import { useApi } from '@/lib/use-api';
import { AttentionPanel } from './attention-panel';
import { ItemPanel } from './item-panel';
import { ActionButtons, ORDER_ACTIONS } from './order-actions';
import { ProfitPanel } from './profit-panel';

export function OrderPage({ id }: { id: string }) {
  const order = useApi<Order>(orderPath(id));
  return (
    <OpenCodes value={order.data ? codesOf(order.data) : []}>
      <ActionArea reload={order.reload}>
        <p className="mb-2">
          <Link href="/orders">All orders</Link>
        </p>
        <Loaded request={order}>{(data) => <OrderView order={data} />}</Loaded>
        <LookAgain isWaiting={!!order.data && isOnItsWay(order.data)} />
      </ActionArea>
    </OpenCodes>
  );
}

function OrderView({ order }: { order: Order }) {
  const { attention, items, finance } = order;
  return (
    <>
      <PageHead title={`Order ${order.orderNumber}`}>
        <StatusBadge labels={ORDER_STATUS} status={order.status} testId="order-status" />
        <span className="text-muted">{channelName(order.channel)}</span>
      </PageHead>
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem] xl:items-start">
        <div className="min-w-0 space-y-4">
          {attention.length > 0 && <AttentionPanel order={order} />}
          {items.map((item) => (
            <ItemPanel key={item.id} order={order} item={item} />
          ))}
        </div>
        <div className="min-w-0 space-y-4">
          <BuyerPanel order={order} />
          {order.refunds.length > 0 && <RefundsPanel order={order} />}
          {finance !== undefined && <ProfitPanel finance={finance} channel={order.channel} />}
          {order.acknowledged.length > 0 && <SeenPanel order={order} />}
        </div>
      </div>
    </>
  );
}

function BuyerPanel({ order }: { order: Order }) {
  // Both can always be needed. The others are here only if nothing that needs attention has them.
  const actions = ORDER_ACTIONS.filter(
    (action) =>
      action === 'buyer-email' ||
      action === 'page-link' ||
      !order.attention.some((each) => each.actions.includes(action)),
  );
  // Shopee has no call for it: there the time only means that nothing is left for us to do.
  const confirmedAt = order.channel === 'LAZADA' ? order.channelConfirmedAt : null;
  return (
    <Panel title="Buyer and order">
      <Facts
        facts={[
          ['Name', order.buyerName ?? 'Not given'],
          ['Email', order.buyerEmail ?? 'Not given'],
          ['Total', <Money key="total" value={order.grossMyr} currency="MYR" />],
          ['Ordered', <Time key="ordered" value={order.orderedAt} />],
          ['Paid', order.paidAt ? <Time value={order.paidAt} /> : 'Not yet'],
          ['Cancelled', order.cancelledAt && <Time value={order.cancelledAt} />],
          ['Lazada told', confirmedAt && <Time value={confirmedAt} />],
        ]}
      />
      <div className="mt-3 flex flex-wrap gap-2 empty:hidden">
        <ActionButtons order={order} actions={actions} />
      </div>
    </Panel>
  );
}

function RefundsPanel({ order: { refunds } }: { order: Order }) {
  return (
    <Panel title="Refunds">
      <ul className="space-y-2">
        {refunds.map(({ id, status }, index) => (
          <li key={id} className="flex items-center gap-2">
            <Link href={`/refunds/${id}`}>Refund {index + 1}</Link>
            <StatusBadge labels={REFUND_STATUS} status={status} />
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/** What needed attention before, and who has seen it. */
function SeenPanel({ order }: { order: Order }) {
  return (
    <Panel title="Settled before">
      <ul className="space-y-2">
        {order.acknowledged.map(({ code, by, at }, index) => (
          <li key={index}>
            {attentionTitle(code, codesOf(order))}
            <span className="block text-xs text-muted">
              {by?.name ?? 'Someone'}, <Time value={at} />
            </span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
