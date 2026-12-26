'use client';

import { useState } from 'react';
import { ActionForm } from '@/components/actions';
import { Button } from '@/components/button';
import { AmountField } from '@/components/field';
import { Facts, Panel } from '@/components/panel';
import { Badge, Money, StatusBadge, Time } from '@/components/values';
import { CREDIT_STATUS, profileText, terminationText, UNIT_STATUS, USAGE } from '@/lib/codes';
import { recordCredit, type RefundLine } from '@/lib/endpoints/refunds';

/** One eSIM of the refund: its use, the buyer's money, and the provider's credit. */
export function LinePanel({ line, isDecided }: { line: RefundLine; isDecided: boolean }) {
  const { item, unit, termination, creditStatus, providerCreditUsd: credit, costUsd } = line;
  const ending = termination.isOpen
    ? 'We are asking the provider to end it.'
    : termination.result && terminationText(termination.result);
  return (
    <Panel
      title={unit ? `eSIM ${unit.number}` : 'eSIM not confirmed yet'}
      aside={unit && <StatusBadge labels={UNIT_STATUS} status={unit.status} />}
    >
      <Facts
        facts={[
          ['Product', item.title || item.sku],
          ['Use', <Use key="use" line={line} />],
          ['Buyer paid', <Money key="paid" value={line.paidMyr} currency="MYR" />],
          [
            isDecided ? 'Buyer gets' : 'Buyer would get',
            line.buyerRefundMyr !== null && <Money value={line.buyerRefundMyr} currency="MYR" />,
          ],
          ['It cost us', costUsd && <Money value={costUsd} currency="USD" />],
          [
            'Provider credit',
            // Nothing can be claimed before the refund is approved.
            (isDecided || creditStatus === 'RECORDED') && (
              <span className="inline-flex flex-wrap items-center gap-2">
                <StatusBadge labels={CREDIT_STATUS} status={creditStatus} />
                {credit && <Money value={credit} currency="USD" />}
              </span>
            ),
          ],
          ['Ending it', ending],
        ]}
      />
      {line.canRecordCredit && <CreditForm line={line} />}
    </Panel>
  );
}

function Use({ line: { unit, usage } }: { line: RefundLine }) {
  const { isIssued, atRequest, checkedAt, profileState, usedMb, totalMb } = usage;
  if (!unit) return 'Known once the eSIM is confirmed';
  if (!isIssued) return 'No eSIM was issued';
  if (!checkedAt) return <Badge label={['Not checked yet', 'neutral']} />;
  return (
    <>
      <StatusBadge labels={USAGE} status={atRequest} />
      <span className="mt-1 block text-muted">
        {profileState && `${profileText(profileState)}. `}
        {usedMb !== null && `${usedMb} MB used${totalMb === null ? '' : ` of ${totalMb} MB`}. `}
        Checked <Time value={checkedAt} />
      </span>
    </>
  );
}

function CreditForm({ line }: { line: RefundLine }) {
  const isRecorded = line.creditStatus === 'RECORDED';
  const [isOpen, setIsOpen] = useState(false);
  const [amount, setAmount] = useState('');
  if (isRecorded && !isOpen) {
    return (
      <div className="mt-3">
        <Button onClick={() => setIsOpen(true)}>Correct the credit</Button>
      </div>
    );
  }
  return (
    <div className="mt-4 max-w-md border-t border-line pt-4">
      <ActionForm
        submit={isRecorded ? 'Save the correction' : 'Record credit'}
        onSubmit={async () => {
          await recordCredit(line.id, amount);
          return 'The provider’s credit is recorded.';
        }}
        onDone={() => {
          setIsOpen(false);
          setAmount('');
        }}
        onCancel={isRecorded ? () => setIsOpen(false) : undefined}
      >
        <AmountField
          label="Provider credit (USD)"
          name="amountUsd"
          hint={
            <>
              Claim it from the provider first.
              {line.costUsd && (
                <>
                  {' '}
                  At most <Money value={line.costUsd} currency="USD" />, what the eSIM cost us.
                </>
              )}{' '}
              Enter 0 if they gave nothing back.
            </>
          }
          required
          value={amount}
          onChange={setAmount}
        />
      </ActionForm>
    </div>
  );
}
