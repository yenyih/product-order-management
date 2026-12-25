'use client';

import { useEffect, useState } from 'react';
import { ActionForm } from '@/components/actions';
import { BelowCost, lossesOf } from '@/components/below-cost';
import { ErrorNote } from '@/components/error-note';
import { TextField } from '@/components/field';
import { Panel } from '@/components/panel';
import { Time } from '@/components/values';
import { brokenLimitText, CHANNELS, fieldErrors } from '@/lib/codes';
import type { Channel } from '@/lib/endpoints/orders';
import type { Loss } from '@/lib/endpoints/prices';
import {
  type Preview,
  previewPricing,
  type PricingRule,
  type PricingSetting,
  savePricing,
} from '@/lib/endpoints/settings';
import { count } from '@/lib/format';
import { isSameNumber } from '@/lib/price-edits';
import { useCheck } from '@/lib/use-check';
import { NewerNote } from './newer-note';

const ruleOf = ({ markup, usdMyrRate }: PricingRule): PricingRule => ({ markup, usdMyrRate });
const isSame = (a: PricingRule, b: PricingRule) =>
  isSameNumber(a.markup, b.markup) && isSameNumber(a.usdMyrRate, b.usdMyrRate);
const preview = (question: string) => previewPricing(JSON.parse(question) as PricingRule);

/** The markup and the rate, with what they would do before they are saved. */
export function PricingForm({
  stored,
  onUnsaved,
}: {
  stored: PricingSetting;
  onUnsaved: (form: string, isUnsaved: boolean) => void;
}) {
  // What the person has seen, which is what theirs is based on.
  const [seen, setSeen] = useState(stored);
  const [entered, setEntered] = useState(() => ruleOf(stored));
  // As the API asked for it when saving was tried, for exactly these values.
  const [asked, setAsked] = useState<{ of: PricingRule; losses: Loss[] }>();
  const [confirmed, setConfirmed] = useState<object>();
  const isUnsaved = !isSame(entered, seen);
  const isNewer = stored.id !== seen.id;
  const take = () => {
    setSeen(stored);
    setEntered(ruleOf(stored));
  };
  // Nothing is lost by it: nothing was entered, or the same as what is there now.
  if (isNewer && (!isUnsaved || isSame(entered, stored))) take();
  useEffect(() => {
    onUnsaved('pricing', isUnsaved);
    return () => onUnsaved('pricing', false);
  }, [onUnsaved, isUnsaved]);

  // Asked again after someone else has saved, as that changes what is new.
  const { answer, error, again } = useCheck(JSON.stringify(entered), stored.id, preview);
  const belowCost = asked?.of === entered ? asked.losses : answer?.belowCost.prices;
  const hasToConfirm =
    answer !== undefined &&
    ((belowCost?.length ?? 0) > 0 || answer.belowCost.isEveryDefault);
  const isConfirmed = confirmed === entered;
  const wrong = fieldErrors(error);
  const change = (part: Partial<PricingRule>) => setEntered({ ...entered, ...part });
  return (
    <Panel title="Default prices">
      <p className="mb-3 max-w-3xl text-muted">
        Default price = cost in USD × markup × rate. Prices with an override stay as they are. Now:
        markup {stored.markup}, MYR {stored.usdMyrRate} for USD 1, since{' '}
        <Time value={stored.effectiveFrom} />
        {stored.createdBy && `, set by ${stored.createdBy.name}`}.
      </p>
      <ActionForm
        submit="Save markup and rate"
        isDisabled={
          !isUnsaved ||
          isNewer ||
          answer === undefined ||
          answer.violations.length > 0 ||
          (hasToConfirm && !isConfirmed)
        }
        onSubmit={async () => {
          try {
            await savePricing(entered, seen.id, hasToConfirm && isConfirmed);
            return 'Saved. The website has the new prices, and the marketplaces are being told.';
          } catch (problem) {
            const losses = lossesOf(problem);
            if (losses) setAsked({ of: entered, losses });
            throw problem;
          }
        }}
      >
        <div className="grid max-w-md grid-cols-2 gap-3">
          <TextField
            label="Markup"
            name="markup"
            hint="1.5 is half more than the cost."
            inputMode="decimal"
            autoComplete="off"
            required
            value={entered.markup}
            error={wrong.get('markup')}
            onChange={(markup) => change({ markup })}
          />
          <TextField
            label="MYR for USD 1"
            name="usdMyrRate"
            inputMode="decimal"
            autoComplete="off"
            required
            value={entered.usdMyrRate}
            error={wrong.get('usdMyrRate')}
            onChange={(usdMyrRate) => change({ usdMyrRate })}
          />
        </div>
        {isNewer && isUnsaved && (
          <NewerNote onKeep={() => setSeen(stored)} onTake={take}>
            <p>
              <strong>{stored.createdBy?.name ?? 'Someone else'} has changed this since:</strong>{' '}
              markup {stored.markup}, MYR {stored.usdMyrRate} for USD 1.
            </p>
          </NewerNote>
        )}
        {isUnsaved && (
          <section aria-label="What would change" aria-live="polite" className="space-y-3">
            <h3 className="font-semibold">What would change</h3>
            {answer ? (
              <Effects preview={answer} />
            ) : error === undefined ? (
              <p className="text-muted">Working it out…</p>
            ) : (
              wrong.size === 0 && (
                <ErrorNote
                  error={error}
                  onReload={() => {
                    again();
                    return Promise.resolve(true);
                  }}
                />
              )
            )}
            {hasToConfirm && (
              <>
                {answer.belowCost.isEveryDefault && (
                  <p className="font-medium text-red-800">
                    With a markup under 1, every default price is below what the eSIM costs.
                  </p>
                )}
                <BelowCost
                  losses={belowCost ?? []}
                  isConfirmed={isConfirmed}
                  onConfirm={(isOn) => setConfirmed(isOn ? entered : undefined)}
                />
              </>
            )}
          </section>
        )}
      </ActionForm>
    </Panel>
  );
}

function Effects({ preview: { changed, violations } }: { preview: Preview }) {
  return (
    <>
      <ul className="flex flex-wrap gap-x-6 gap-y-1">
        {(Object.keys(CHANNELS) as Channel[]).map((channel) => (
          <li key={channel}>
            {CHANNELS[channel]}: <strong>{count(changed[channel], 'price')}</strong>
          </li>
        ))}
      </ul>
      {violations.length > 0 && (
        <div className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-red-900">
          <p className="font-medium">
            It can’t be saved like this, as {count(violations.length, 'listing')} would break a
            limit. Change an override of each first, or enter other values:
          </p>
          <ul className="mt-1 max-h-60 list-disc overflow-y-auto pl-5">
            {violations.map((violation, index) => (
              <li key={index}>{brokenLimitText(violation)}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
