import type { ReactNode } from 'react';
import { Panel } from '@/components/panel';
import { Money, StatusBadge, Time } from '@/components/values';
import { FINANCE_STATE } from '@/lib/codes';
import type { Channel, OrderFinance } from '@/lib/endpoints/orders';

const SETTLEMENT: Partial<Record<Channel, string>> = {
  SHOPEE: 'Shopee’s escrow amount for this order',
  LAZADA: 'The sum of Lazada’s finance transactions for this order',
};

/** What we make on the order, with where each number comes from. The API adds them up. */
export function ProfitPanel({
  finance,
  channel,
}: {
  finance: OrderFinance | null;
  channel: Channel;
}) {
  if (!finance) {
    return (
      <Panel title="Profit">
        <p className="text-muted">Nothing is calculated before the order is paid.</p>
      </Panel>
    );
  }
  const { sources, waitsFor } = finance;
  const { earned, buyerRefund } = sources;
  return (
    <Panel
      title="Profit"
      aside={<StatusBadge labels={FINANCE_STATE} status={finance.state} testId="profit-state" />}
    >
      <dl className="space-y-2">
        <Row name="Earned" value={finance.earnedMyr}>
          {earned.from === 'SETTLEMENT' ? (
            <>
              {SETTLEMENT[channel] ?? 'The marketplace’s settlement'}
              {earned.readAt && (
                <>
                  , read <Time value={earned.readAt} />
                </>
              )}
            </>
          ) : earned.from === 'PAYMENT' ? (
            `What the buyer paid, less ${earned.feePct}% payment fee and refunds`
          ) : (
            `Our estimate: the item prices, less ${earned.feePct}% marketplace fee and refunds`
          )}
        </Row>
        <Row name="eSIM cost" value={finance.costMyr}>
          The provider’s prices of our purchases, at MYR {sources.cost.usdMyrRate} per USD
        </Row>
        <Row name="Provider credit" value={finance.providerCreditMyr}>
          Credits recorded by staff, at MYR {sources.providerCredit.usdMyrRate} per USD
        </Row>
        <div className="border-t border-line pt-2">
          <Row name="Profit" value={finance.profitMyr} isTotal>
            Earned − eSIM cost + provider credit
          </Row>
        </div>
        <Row name="Refunded to the buyer" value={finance.buyerRefundMyr}>
          {buyerRefund.isSubtracted
            ? 'From the refunds of this order. Already taken off “Earned”'
            : 'From the refunds of this order. The marketplace’s figure is after refunds, so it is not taken off again'}
        </Row>
      </dl>
      {waitsFor.length > 0 && (
        <div className="mt-3 border-t border-line pt-3">
          <h3 className="font-medium">Why it is not final</h3>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {waitsFor.map(({ code, explanation }) => (
              <li key={code}>{explanation}</li>
            ))}
          </ul>
        </div>
      )}
      <p className="mt-3 text-xs text-muted">
        Calculated <Time value={finance.computedAt} />
      </p>
    </Panel>
  );
}

function Row({
  name,
  value,
  isTotal = false,
  children,
}: {
  name: string;
  value: string;
  isTotal?: boolean;
  /** Where the number comes from. */
  children: ReactNode;
}) {
  return (
    <div className={`grid grid-cols-[1fr_auto] gap-x-3 ${isTotal ? 'font-semibold' : ''}`}>
      <dt>{name}</dt>
      <dd className="text-right">
        <Money value={value} currency="MYR" />
      </dd>
      <dd className="col-span-2 text-xs font-normal text-muted">{children}</dd>
    </div>
  );
}
