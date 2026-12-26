'use client';

import { useEffect, useState } from 'react';
import { ActionForm } from '@/components/actions';
import { TextField } from '@/components/field';
import { Panel } from '@/components/panel';
import { ApiError, apiFetch } from '@/lib/api';
import { CHANNELS } from '@/lib/codes';
import {
  type ChannelInput,
  type ChannelSetting,
  saveChannel,
  type Settings,
  SETTINGS,
} from '@/lib/endpoints/settings';
import { isSameNumber } from '@/lib/price-edits';
import { NewerNote } from './newer-note';

/** As it is typed. Empty means no limit. */
interface Entered {
  fee: string;
  variations: string;
  ratio: string;
}

const enteredOf = ({ estimatedFeePct, maxVariations, maxPriceRatio }: ChannelInput): Entered => ({
  fee: estimatedFeePct,
  variations: maxVariations === null ? '' : String(maxVariations),
  ratio: maxPriceRatio ?? '',
});
const isSame = (a: Entered, b: Entered) =>
  isSameNumber(a.fee, b.fee) &&
  isSameNumber(a.variations, b.variations) &&
  isSameNumber(a.ratio, b.ratio);

const newer = () =>
  new ApiError(409, 'SETTINGS_CHANGED', 'Someone else has changed this since. Reload to see it');

/** What a channel charges and allows. */
export function ChannelForm({
  stored,
  onUnsaved,
}: {
  stored: ChannelSetting;
  onUnsaved: (form: string, isUnsaved: boolean) => void;
}) {
  const { channel, maxTiers } = stored;
  const name = CHANNELS[channel];
  const now = enteredOf(stored);
  // What the person has seen, which is what theirs is based on.
  const [seen, setSeen] = useState(now);
  const [entered, setEntered] = useState(now);
  const isUnsaved = !isSame(entered, seen);
  const isNewer = !isSame(now, seen);
  const take = () => {
    setSeen(now);
    setEntered(now);
  };
  if (isNewer && (!isUnsaved || isSame(entered, now))) take();
  useEffect(() => {
    onUnsaved(channel, isUnsaved);
    return () => onUnsaved(channel, false);
  }, [onUnsaved, channel, isUnsaved]);
  const change = (part: Partial<Entered>) => setEntered({ ...entered, ...part });
  return (
    <Panel title={name}>
      <ActionForm
        submit={`Save ${name}`}
        isDisabled={!isUnsaved || isNewer}
        onSubmit={async () => {
          // The API saves over whatever is there, so look first.
          const latest = (await apiFetch<Settings>(SETTINGS)).channels.find(
            (each) => each.channel === channel,
          )!;
          const there = enteredOf(latest);
          if (!isSame(there, seen) && !isSame(there, entered)) throw newer();
          await saveChannel(channel, {
            estimatedFeePct: entered.fee,
            maxVariations: entered.variations === '' ? null : Number(entered.variations),
            maxPriceRatio: entered.ratio === '' ? null : entered.ratio,
          });
          return `The settings of ${name} are saved.`;
        }}
      >
        <TextField
          label="Fee of the channel (%)"
          name="estimatedFeePct"
          hint="For estimated profit, until the real fee is known."
          inputMode="decimal"
          autoComplete="off"
          required
          value={entered.fee}
          onChange={(fee) => change({ fee })}
        />
        <TextField
          label="Most variations of a listing"
          name="maxVariations"
          hint="Empty means no limit."
          inputMode="numeric"
          autoComplete="off"
          pattern="\d{1,5}"
          title="A whole number, or nothing"
          value={entered.variations}
          onChange={(variations) => change({ variations })}
        />
        <TextField
          label="Dearest price over cheapest, at most"
          name="maxPriceRatio"
          hint="7 means 7 times as much. Empty means no limit."
          inputMode="decimal"
          autoComplete="off"
          value={entered.ratio}
          onChange={(ratio) => change({ ratio })}
        />
        <p className="text-xs text-muted">Tiers of a listing: {maxTiers}. This can’t be changed.</p>
        {isNewer && isUnsaved && (
          <NewerNote onKeep={() => setSeen(now)} onTake={take}>
            <p>
              <strong>Someone else has changed this since:</strong> fee {now.fee}%,{' '}
              {now.variations === ''
                ? 'any number of variations'
                : `at most ${now.variations} variations`}
              , {now.ratio === '' ? 'any price range' : `at most ${now.ratio} times the cheapest`}.
            </p>
          </NewerNote>
        )}
      </ActionForm>
    </Panel>
  );
}
