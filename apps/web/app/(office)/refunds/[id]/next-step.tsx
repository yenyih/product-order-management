'use client';

import { useState } from 'react';
import { ActionDialog, ActionForm, useActions } from '@/components/actions';
import { Button } from '@/components/button';
import { AmountField, TextField } from '@/components/field';
import { Money, StatusBadge } from '@/components/values';
import { profileText, UNIT_STATUS } from '@/lib/codes';
import {
  type Refund,
  refundCalls,
  type RefundLine,
  type UnitsToConfirm,
} from '@/lib/endpoints/refunds';
import { count } from '@/lib/format';
import type { RefundStep } from '@/lib/refund-steps';

/** What is next with the refund, and the form for it if this person may do it. */
export function NextStep({ refund, step }: { refund: Refund; step: RefundStep }) {
  const { open } = useActions();
  // Kept here, so that nothing entered is lost while the use has to be checked again.
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const calls = refundCalls(refund.id);
  const lines = refund.lines.filter((line) => line.active);
  return (
    <section
      aria-labelledby="next"
      className="space-y-4 rounded-lg border border-blue-200 bg-accent-soft p-4"
    >
      <div>
        <h2 id="next" className="text-base font-semibold">
          What is next
        </h2>
        <p className="mt-1">{step.text}</p>
      </div>

      {step.canConfirmUnits && <ConfirmUnits refund={refund} />}

      {step.approval !== 'NO' && (
        <ApproveForm
          refund={refund}
          lines={lines}
          isUsageUnknown={step.approval === 'UNKNOWN_USE'}
          amounts={amounts}
          onChange={(lineId, amount) => setAmounts({ ...amounts, [lineId]: amount })}
        />
      )}

      {step.canMarkPaid && <PaidForm refund={refund} />}

      {(step.canCheck || step.canReject) && (
        <div className="flex flex-wrap items-start gap-2 border-t border-blue-200 pt-4">
          {step.canCheck && (
            <ActionForm
              submit="Check the use now"
              isSecondary={!step.mustCheck}
              onSubmit={async () => {
                await calls.checkUsage();
                return 'The provider was asked. Its answer is below.';
              }}
            />
          )}
          {step.canReject && (
            <Button onClick={() => open(<RejectDialog refund={refund} />)}>Reject</Button>
          )}
        </div>
      )}
    </section>
  );
}

const unitName = (line: RefundLine) =>
  `eSIM ${line.unit!.number} · ${line.item.title || line.item.sku}`;

function ApproveForm({
  refund,
  lines,
  isUsageUnknown,
  amounts,
  onChange,
}: {
  refund: Refund;
  lines: RefundLine[];
  isUsageUnknown: boolean;
  amounts: Record<string, string>;
  onChange: (lineId: string, amount: string) => void;
}) {
  const [decidesAnyway, setDecidesAnyway] = useState(false);
  return (
    <ActionForm
      submit="Approve refund"
      onSubmit={async () => {
        await refundCalls(refund.id).approve(
          lines.map(({ id, unit }) => ({ unitId: unit!.id, buyerRefundMyr: amounts[id] ?? '' })),
          isUsageUnknown,
        );
        return 'Approved. The buyer can’t see the QR code any more.';
      }}
    >
      {lines.map((line, index) => (
        <div key={line.id} role="group" aria-label={unitName(line)}>
          <p className="mb-2 font-medium wrap-anywhere">{unitName(line)}</p>
          <div className="flex max-w-md flex-wrap items-start gap-2">
            <div className="min-w-48 flex-1">
              <AmountField
                label="Refund to the buyer (MYR)"
                name={`lines.${index}.buyerRefundMyr`}
                required
                value={amounts[line.id] ?? ''}
                onChange={(amount) => onChange(line.id, amount)}
              />
            </div>
            {line.suggestedRefundMyr !== null && (
              // Level with the input, where there is room beside it.
              <div className="sm:mt-6">
                <Button onClick={() => onChange(line.id, line.suggestedRefundMyr!)}>
                  <span>
                    All of it: <Money value={line.suggestedRefundMyr} currency="MYR" />
                  </span>
                </Button>
              </div>
            )}
          </div>
          <p className="mt-1 text-xs text-muted">
            The buyer paid <Money value={line.paidMyr} currency="MYR" />.{' '}
            {line.suggestedRefundMyr === null &&
              'It may have been used, so weigh how much of it is left. '}
            Enter 0 if the buyer gets nothing.
          </p>
        </div>
      ))}
      {isUsageUnknown && (
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            required
            className="mt-0.5"
            checked={decidesAnyway}
            onChange={(event) => setDecidesAnyway(event.target.checked)}
          />
          I decide without knowing whether the eSIM was used.
        </label>
      )}
    </ActionForm>
  );
}

function RejectDialog({ refund }: { refund: Refund }) {
  const [reason, setReason] = useState('');
  return (
    <ActionDialog
      title="Reject this refund?"
      submit="Reject refund"
      isDangerous
      onSubmit={async () => {
        await refundCalls(refund.id).reject(reason);
        return 'Rejected. The buyer keeps the eSIMs.';
      }}
    >
      <p>The buyer gets no money back, and keeps the eSIMs. This can’t be undone.</p>
      <TextField
        label="Reason"
        name="reason"
        hint="For your colleagues. The buyer is not told by us."
        required
        maxLength={500}
        value={reason}
        onChange={setReason}
      />
    </ActionDialog>
  );
}

function PaidForm({ refund }: { refund: Refund }) {
  const [reference, setReference] = useState('');
  return (
    <ActionForm
      submit="Mark buyer as refunded"
      onSubmit={async () => {
        await refundCalls(refund.id).markBuyerRefunded(reference);
        return 'Saved: the buyer has the money back.';
      }}
    >
      <p>
        The buyer gets{' '}
        <strong>
          <Money value={refund.buyerRefundMyr} currency="MYR" />
        </strong>
        . We do not pay it for you.
      </p>
      <div className="max-w-md">
        <TextField
          label="Payment reference"
          name="paymentReference"
          hint="From the bank or payment service, so that the payment can be found again."
          required
          maxLength={100}
          autoComplete="off"
          value={reference}
          onChange={setReference}
        />
      </div>
    </ActionForm>
  );
}

/** Starts with the units that are most likely meant. Someone has to agree. */
function ConfirmUnits({ refund }: { refund: Refund }) {
  const [chosen, setChosen] = useState(
    () => new Set(refund.unitsToConfirm.flatMap(({ suggestedUnitIds }) => suggestedUnitIds)),
  );
  const toggle = (id: string) => {
    const next = new Set(chosen);
    if (!next.delete(id)) next.add(id);
    setChosen(next);
  };
  // Units that are gone meanwhile must not be sent.
  const picked = refund.unitsToConfirm.map(({ units }) => units.filter(({ id }) => chosen.has(id)));
  const isComplete = refund.unitsToConfirm.every(
    (each, index) => picked[index]!.length === each.count,
  );
  return (
    <ActionForm
      submit="Confirm the eSIMs"
      isDisabled={!isComplete}
      onSubmit={async () => {
        const units = picked.flat();
        await refundCalls(refund.id).confirmUnits(units.map(({ id }) => id));
        return `Confirmed: this refund is about eSIM ${units.map(({ number }) => number).join(', ')}.`;
      }}
    >
      {refund.unitsToConfirm.map((each) => (
        <UnitChoice
          key={each.itemId}
          choice={each}
          title={refund.lines.find(({ item }) => item.id === each.itemId)?.item.title ?? ''}
          chosen={chosen}
          onToggle={toggle}
        />
      ))}
    </ActionForm>
  );
}

function UnitChoice({
  choice: { count: needed, units, suggestedUnitIds },
  title,
  chosen,
  onToggle,
}: {
  choice: UnitsToConfirm;
  title: string;
  chosen: Set<string>;
  onToggle: (id: string) => void;
}) {
  const number = units.filter(({ id }) => chosen.has(id)).length;
  return (
    <fieldset>
      <legend className="mb-1 font-medium">
        {title}: choose {count(needed, 'eSIM')}
      </legend>
      <div className="divide-y divide-line rounded-md border border-line bg-white">
        {units.map((unit) => (
          <label
            key={unit.id}
            className="flex cursor-pointer flex-wrap items-center gap-2 px-3 py-2"
          >
            <input
              type="checkbox"
              checked={chosen.has(unit.id)}
              onChange={() => onToggle(unit.id)}
            />
            eSIM {unit.number}
            <StatusBadge labels={UNIT_STATUS} status={unit.status} />
            <span className="text-muted">
              {[
                unit.profileState && profileText(unit.profileState),
                unit.activatedAt ? 'in use' : null,
                suggestedUnitIds.includes(unit.id) && 'most likely',
              ]
                .filter((part) => part)
                .join(' · ')}
            </span>
          </label>
        ))}
      </div>
      <p role="status" className="mt-1 text-xs text-muted">
        {number} of {needed} chosen. The marketplace did not say which. The least used are chosen
        first.
      </p>
    </fieldset>
  );
}
