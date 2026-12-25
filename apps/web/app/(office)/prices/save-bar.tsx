'use client';

import { useState } from 'react';
import { ActionForm, useActions } from '@/components/actions';
import { BelowCost, type Loss, lossesOf } from '@/components/below-cost';
import { Button } from '@/components/button';
import { FilterLink } from '@/components/filter-link';
import { Money } from '@/components/values';
import { CHANNELS } from '@/lib/codes';
import type { Channel } from '@/lib/endpoints/orders';
import { setPrices } from '@/lib/endpoints/prices';
import { count } from '@/lib/format';
import * as prices from '@/lib/price-edits';
import { TextButton } from './price-cells';

const savedText = (channel: Channel, changed: number): string => {
  if (changed === 0) return 'These prices were saved already.';
  const it = changed === 1 ? 'it' : 'them';
  const isListed = changed === 1 ? 'it is' : 'they are';
  const next =
    channel === 'WEBSITE'
      ? `Buyers see ${it} at once where ${isListed} listed.`
      : `Where ${isListed} listed, we are sending ${it} to ${CHANNELS[channel]}.`;
  return `${count(changed, 'price')} saved. ${next}`;
};

/** Everything that was changed on one channel, wherever in the list. It is saved together. */
export function SaveBar({
  channel,
  edits,
  onChange,
  onSending,
  others,
}: {
  channel: Channel;
  edits: prices.Edits;
  onChange: (edits: prices.Edits) => void;
  onSending: (isSending: boolean) => void;
  /** Channels with changes of their own. */
  others: { channel: Channel; changes: number }[];
}) {
  const { keepFocus } = useActions();
  // What the API wants to have confirmed, for exactly these edits.
  const [asked, setAsked] = useState<{ of: prices.Edits; losses: Loss[] }>();
  const [isConfirmed, setIsConfirmed] = useState(false);
  const losses = asked?.of === edits ? asked.losses : undefined;
  const pending = prices.pendingOf(edits);
  const changes = prices.changesOf(edits);
  const wrong = prices.problems(edits).length;
  const save = async () => {
    onSending(true);
    try {
      const { changed } = await setPrices(channel, changes, losses !== undefined && isConfirmed);
      return savedText(channel, changed);
    } catch (error) {
      onSending(false);
      const found = lossesOf(error);
      if (found) {
        setAsked({ of: edits, losses: found });
        setIsConfirmed(false);
      }
      throw error;
    }
  };
  return (
    <section
      aria-label="Unsaved prices"
      className="sticky bottom-2 z-10 mt-4 max-h-[70dvh] overflow-y-auto rounded-lg border border-slate-300 bg-white p-3 shadow-lg"
    >
      <ActionForm
        submit="Save prices"
        isDisabled={changes.length === 0 || wrong > 0 || (losses !== undefined && !isConfirmed)}
        onSubmit={save}
        onDone={() => {
          onChange({});
          onSending(false);
          keepFocus();
        }}
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <p className="font-medium">
            {pending.length === 0
              ? 'No changes. Enter overrides in the table, and save them here together.'
              : `${count(pending.length, 'price')} changed on ${CHANNELS[channel]}`}
          </p>
          {wrong > 0 && (
            <p className="text-red-800">
              {wrong} of them can’t be saved as {wrong === 1 ? 'it is' : 'they are'}.
            </p>
          )}
          {pending.length > 0 && <Button onClick={() => onChange({})}>Undo all</Button>}
          {others.map(({ channel: other, changes: number }) => (
            <p key={other}>
              <FilterLink
                changes={{ view: other === 'WEBSITE' ? undefined : other, cursor: undefined }}
              >
                Not saved yet on {CHANNELS[other]}: {count(number, 'price')}
              </FilterLink>
            </p>
          ))}
        </div>
        {pending.length > 0 && (
          <details>
            <summary className="cursor-pointer text-accent">Show the changes</summary>
            <ul className="mt-2 max-h-60 divide-y divide-line overflow-y-auto">
              {pending.map((edit) => (
                <Change
                  key={edit.row.productId}
                  edit={edit}
                  onUndo={() => onChange(prices.undo(edits, edit.row.productId))}
                />
              ))}
            </ul>
          </details>
        )}
        {losses && <BelowCost losses={losses} isConfirmed={isConfirmed} onConfirm={setIsConfirmed} />}
      </ActionForm>
    </section>
  );
}

function Change({ edit, onUndo }: { edit: prices.Edit; onUndo: () => void }) {
  const { row, next } = edit;
  const price = prices.nextPrice(edit);
  return (
    <li className="flex flex-wrap items-baseline gap-x-3 py-1">
      <span>{row.name}</span>
      <span>
        <Money value={row.priceMyr} currency="MYR" /> →{' '}
        {price ? (
          <Money value={price} currency="MYR" />
        ) : (
          <span className="text-red-800">{next === '' ? 'empty' : `“${next}”`}</span>
        )}
        {next === null && ', the default'}
      </span>
      <TextButton label={`Undo ${row.name}`} isDisabled={false} onClick={onUndo}>
        Undo
      </TextButton>
    </li>
  );
}
