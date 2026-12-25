'use client';

import { useState } from 'react';
import { ActionForm, useActions } from '@/components/actions';
import { BelowCost, lossesOf } from '@/components/below-cost';
import { Button } from '@/components/button';
import { FilterLink } from '@/components/filter-link';
import { Money } from '@/components/values';
import { isUnsure } from '@/lib/api';
import { CHANNELS } from '@/lib/codes';
import type { Channel } from '@/lib/endpoints/orders';
import { type Loss, setPrices } from '@/lib/endpoints/prices';
import { count } from '@/lib/format';
import * as prices from '@/lib/price-edits';
import { Overtaken, TextButton } from './price-cells';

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

/** How the last save of a channel stands. `unsure`: without an answer, it may have worked. */
export type Saving = 'sending' | 'failed' | 'unsure';

const STANDS: Record<Saving, string> = {
  sending: 'Still saving',
  failed: 'Not saved yet',
  unsure: 'Perhaps not saved',
};

/** Everything that was changed on one channel, wherever in the list. It is saved together. */
export function SaveBar({
  channel,
  isShown,
  edits,
  onChange,
  onSaving,
  others,
}: {
  channel: Channel;
  isShown: boolean;
  edits: prices.Edits;
  onChange: (update: prices.Update) => void;
  onSaving: (state: Saving | undefined) => void;
  /** Channels with changes of their own. */
  others: { channel: Channel; changes: number; saving: Saving | undefined }[];
}) {
  const { keepFocus } = useActions();
  const pending = prices.pendingOf(edits);
  const changes = prices.changesOf(edits);
  const wrong = pending.length - changes.length;
  // What the API wants to have confirmed, for exactly what was sent. Once that changes, both the
  // list and the tick are gone, also if it is changed back.
  const sent = JSON.stringify(changes);
  const [asked, setAsked] = useState<{ of: string; losses: Loss[] }>();
  const [isConfirmed, setIsConfirmed] = useState(false);
  if (asked && asked.of !== sent) {
    setAsked(undefined);
    setIsConfirmed(false);
  }
  const losses = asked?.losses;
  const save = async () => {
    onSaving('sending');
    try {
      const { changed } = await setPrices(channel, changes, losses !== undefined && isConfirmed);
      return savedText(channel, changed);
    } catch (error) {
      onSaving(isUnsure(error) ? 'unsure' : 'failed');
      const found = lossesOf(error);
      if (found) {
        setAsked({ of: sent, losses: found });
        setIsConfirmed(false);
      }
      throw error;
    }
  };
  return (
    <section
      hidden={!isShown}
      aria-label="Unsaved prices"
      className="sticky bottom-2 z-10 mt-4 max-h-[70dvh] overflow-y-auto rounded-lg border border-slate-300 bg-white p-3 shadow-lg"
    >
      <ActionForm
        submit="Save prices"
        isDisabled={changes.length === 0 || wrong > 0 || (losses !== undefined && !isConfirmed)}
        onSubmit={save}
        onDone={() => {
          onChange(() => ({}));
          onSaving(undefined);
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
          {pending.length > 0 && <Button onClick={() => onChange(() => ({}))}>Undo all</Button>}
          {others.map(({ channel: other, changes: number, saving }) => (
            <p key={other}>
              <FilterLink
                changes={{ view: other === 'WEBSITE' ? undefined : other, cursor: undefined }}
              >
                {STANDS[saving ?? 'failed']} on {CHANNELS[other]}:{' '}
                {count(number, 'price')}
              </FilterLink>
            </p>
          ))}
        </div>
        {others.map(
          ({ channel: other, saving }) =>
            isShown &&
            (saving === 'failed' || saving === 'unsure') && (
              <p key={other} role="alert" className="font-medium text-red-800">
                Saving on {CHANNELS[other]} has stopped
                {saving === 'unsure' && ', and it isn’t certain whether the prices were saved'}. Open
                that channel to see {saving === 'unsure' ? 'what is there' : 'why'}.
              </p>
            ),
        )}
        {pending.length > 0 && (
          <details>
            <summary className="cursor-pointer text-accent">Show the changes</summary>
            <ul className="mt-2 max-h-60 divide-y divide-line overflow-y-auto">
              {pending.map((edit) => (
                <Change
                  key={edit.row.productId}
                  edit={edit}
                  onUndo={() => onChange((now) => prices.undo(now, edit.row.productId))}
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
  const { price, isOvertaken } = prices.standingOf(edit);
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
      {isOvertaken && (
        <span className="text-xs font-medium text-amber-900">
          <Overtaken by={row.overrideMyr} />
        </span>
      )}
    </li>
  );
}
