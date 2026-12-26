'use client';

import Link from 'next/link';
import { useActions } from '@/components/actions';
import { Button } from '@/components/button';
import { Panel } from '@/components/panel';
import { Badge, Money, StatusBadge, Time } from '@/components/values';
import {
  DELIVERY_MEDIUM,
  DELIVERY_STATUS,
  deliveryFailure,
  PURCHASE_STATUS,
  terminationText,
  UNIT_STATUS,
} from '@/lib/codes';
import type { Delivery, Item, Order, Purchase, Unit } from '@/lib/endpoints/orders';
import { count } from '@/lib/format';
import { purchaseNote } from '@/lib/purchase-note';
import { IdentifyDialog } from './identify-dialog';
import { RetryPurchaseDialog, SpareCreditDialog } from './order-actions';

/** One item of the order, with each of its eSIMs. */
export function ItemPanel({ order, item }: { order: Order; item: Item }) {
  const { open } = useActions();
  return (
    <Panel
      title={item.title || 'Item without a title'}
      aside={item.cancelledAt && <Badge label={['Cancelled', 'neutral']} />}
    >
      <p className="text-muted wrap-anywhere">
        {item.quantity} × <Money value={item.unitPriceMyr} currency="MYR" /> · SKU {item.sku}
        {item.productCode && ` · product ${item.productCode}`}
      </p>
      {item.cancelledQuantity > 0 && item.cancelledAt === null && (
        <p className="mt-1 font-medium">
          The marketplace has cancelled {item.cancelledQuantity} of these {item.quantity} eSIMs.
        </p>
      )}
      {item.priceIsEstimate && (
        <p className="mt-1 text-muted">
          The price is an estimate: the marketplace has not said yet what the buyer paid.
        </p>
      )}
      {item.finance && (
        <p className="mt-1 text-muted">
          {item.finance.state === 'FINAL' ? 'Profit' : 'Estimated profit'} of this item:{' '}
          <Money value={item.finance.profitMyr} currency="MYR" />
        </p>
      )}
      {item.productId === null && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <p>We do not know this SKU, so nothing was bought.</p>
          {item.actions.includes('identify') && (
            <Button
              look="primary"
              onClick={() => open(<IdentifyDialog order={order} item={item} />)}
            >
              Choose the product
            </Button>
          )}
        </div>
      )}
      {item.units.length > 0 && (
        <ul className="mt-3 divide-y divide-line border-t border-line">
          {item.units.map((unit) => (
            <UnitRow key={unit.id} order={order} unit={unit} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

const SHOWN_DELIVERIES = 2;

function UnitRow({ order, unit }: { order: Order; unit: Unit }) {
  const { open } = useActions();
  const { termination } = unit;
  // The newest come first. One that keeps failing is tried many times.
  const earlier = unit.deliveries.slice(SHOWN_DELIVERIES);
  return (
    <li className="py-3 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">eSIM {unit.number}</h3>
        <StatusBadge labels={UNIT_STATUS} status={unit.status} />
        {unit.isOnHold && unit.status !== 'REFUNDED' && unit.status !== 'CANCELLED' && (
          <Badge label={['On hold', 'warning']} />
        )}
        {unit.refundId && <Link href={`/refunds/${unit.refundId}`}>Refund</Link>}
        {unit.actions.includes('retry-purchase') && (
          <Button onClick={() => open(<RetryPurchaseDialog order={order} unit={unit} />)}>Buy again</Button>
        )}
      </div>
      {termination?.result && <p className="mt-1">{terminationText(termination.result)}</p>}
      {termination?.isOpen && (
        <p className="mt-1">We are asking the provider to end this refunded eSIM.</p>
      )}
      <ul className="mt-2 space-y-2">
        {unit.purchases.map((purchase) => (
          <PurchaseRow
            key={purchase.id}
            purchase={purchase}
            note={purchaseNote(order, unit, purchase)}
          />
        ))}
        {unit.deliveries.slice(0, SHOWN_DELIVERIES).map((delivery) => (
          <DeliveryRow key={delivery.id} delivery={delivery} />
        ))}
      </ul>
      {earlier.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-accent">
            {count(earlier.length, 'earlier message')}
          </summary>
          <ul className="mt-2 space-y-2">
            {earlier.map((delivery) => (
              <DeliveryRow key={delivery.id} delivery={delivery} />
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}

function PurchaseRow({ purchase, note }: { purchase: Purchase; note: string | undefined }) {
  const { open } = useActions();
  const { costUsd, providerCreditUsd: credit, boughtLateAt, status } = purchase;
  // Nothing was paid for a purchase that bought nothing.
  const boughtNothing = (status === 'FAILED' || status === 'CANCELLED') && boughtLateAt === null;
  const when = purchase.resolvedAt ?? purchase.lastSentAt;
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span>Purchase {purchase.attemptNo}</span>
      <StatusBadge labels={PURCHASE_STATUS} status={status} />
      <span className="text-muted wrap-anywhere">
        {[
          when && <Time key="when" value={when} />,
          note,
          purchase.sendCount > 1 && `sent ${count(purchase.sendCount, 'time')}`,
          purchase.providerOrderNo && `provider’s order ${purchase.providerOrderNo}`,
          costUsd && !boughtNothing && (
            <span key="cost">
              costs <Money value={costUsd} currency="USD" />
            </span>
          ),
          credit && (
            <span key="credit">
              credit <Money value={credit} currency="USD" />
            </span>
          ),
        ]
          .filter((part) => part)
          .map((part, index) => (
            <span key={index}>
              {index > 0 && ' · '}
              {part}
            </span>
          ))}
      </span>
      {purchase.canRecordCredit && (
        <Button onClick={() => open(<SpareCreditDialog purchase={purchase} />)}>
          {credit ? 'Correct credit' : 'Record credit'}
        </Button>
      )}
    </li>
  );
}

function DeliveryRow({ delivery }: { delivery: Delivery }) {
  const { medium, status, error, sentAt, createdAt } = delivery;
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span>{DELIVERY_MEDIUM[medium] ?? medium}</span>
      <StatusBadge labels={DELIVERY_STATUS} status={status} />
      <span className="text-muted">
        <Time value={sentAt ?? createdAt} />
        {error !== null && ` · ${deliveryFailure(error)}`}
      </span>
    </li>
  );
}
