'use client';

import Link from 'next/link';
import { ActionArea } from '@/components/actions';
import { Loaded } from '@/components/loaded';
import { Facts, Note, PageHead, Panel } from '@/components/panel';
import { Money, StatusBadge, Time } from '@/components/values';
import { channelName, REFUND_STATUS } from '@/lib/codes';
import type { Person } from '@/lib/endpoints/orders';
import { type Refund, refundPath } from '@/lib/endpoints/refunds';
import { refundStep } from '@/lib/refund-steps';
import { useApi } from '@/lib/use-api';
import { LinePanel } from './line-panel';
import { NextStep } from './next-step';

/** Whether an answer of the provider is on its way: the first check of the use, or an ending. */
const isMoving = ({ status, lines }: Refund) =>
  lines.some(
    ({ active, usage, termination }) =>
      termination.isOpen ||
      (status === 'REQUESTED' && active && usage.isIssued && usage.checkedAt === null),
  );

export function RefundPage({ id }: { id: string }) {
  const refund = useApi<Refund>(refundPath(id), isMoving);
  return (
    <ActionArea reload={refund.reload}>
      <p className="mb-2">
        <Link href="/refunds">Refunds</Link>
      </p>
      <Loaded request={refund}>{(data) => <RefundView refund={data} />}</Loaded>
    </ActionArea>
  );
}

function RefundView({ refund }: { refund: Refund }) {
  // Lines that are off only matter if all are, as others may have replaced them.
  const active = refund.lines.filter((line) => line.active);
  const lines = active.length > 0 ? active : refund.lines;
  return (
    <>
      <PageHead title={`Refund of order ${refund.orderNumber}`}>
        <StatusBadge labels={REFUND_STATUS} status={refund.status} testId="refund-status" />
        <span className="text-muted">{channelName(refund.channel)}</span>
      </PageHead>
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem] xl:items-start">
        <div className="min-w-0 space-y-4">
          <NextStep refund={refund} step={refundStep(refund)} />
          <Note look="warning">
            <strong>The buyer may have saved the QR code.</strong> After a refund we hide it, but
            the provider can end an eSIM only once it is in use, and not every kind. Until then a
            saved code can still be installed. We watch for that, and flag the order if it happens.
          </Note>
          {lines.map((line) => (
            <LinePanel key={line.id} line={line} isDecided={refund.status !== 'REQUESTED'} />
          ))}
        </div>
        <Panel title="About this refund">
          <Facts
            facts={[
              [
                'Order',
                <Link key="order" href={`/orders/${refund.orderId}`}>
                  {refund.orderNumber}
                </Link>,
              ],
              ['Reason', refund.reason],
              ['Refund number', refund.externalRefundId],
              ['Requested', <Time key="requested" value={refund.requestedAt} />],
              [
                'Decided',
                refund.decidedAt && <By at={refund.decidedAt} person={refund.decidedBy} />,
              ],
              ['Why rejected', refund.rejectionReason],
              [
                'Buyer refunded',
                refund.buyerRefundedAt && (
                  <By at={refund.buyerRefundedAt} person={refund.buyerRefundedBy} />
                ),
              ],
              ['Payment', refund.paymentReference],
              [
                refund.status === 'REQUESTED' ? 'Buyer would get' : 'Buyer gets',
                refund.lines.some((line) => line.active && line.buyerRefundMyr !== null) && (
                  <Money value={refund.buyerRefundMyr} currency="MYR" />
                ),
              ],
            ]}
          />
        </Panel>
      </div>
    </>
  );
}

/** Without a person, the marketplace did it, or the system with what it said. */
const By = ({ at, person }: { at: string; person: Person | null }) => (
  <>
    <Time value={at} />
    {person && ` by ${person.name}`}
  </>
);
