'use client';

import { ApiError } from '@/lib/api';
import { channelName } from '@/lib/codes';
import type { Channel } from '@/lib/endpoints/orders';
import { count } from '@/lib/format';
import { Money } from './values';

/** A price under what the eSIM costs us. */
export interface Loss {
  channel: Channel;
  productCode: string;
  priceMyr: string;
  /** Only for those who may see costs. */
  costMyr?: string;
}

/** What has to be confirmed after `error`, if it is about that. */
export const lossesOf = (error: unknown): Loss[] | undefined =>
  error instanceof ApiError && error.code === 'BELOW_COST' ? (error.details as Loss[]) : undefined;

const SHOWN = 20;

/** The products that would sell below cost, and the question whether that is meant. */
export function BelowCost({
  losses,
  isConfirmed,
  onConfirm,
}: {
  losses: Loss[];
  isConfirmed: boolean;
  onConfirm: (isConfirmed: boolean) => void;
}) {
  return (
    <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2">
      {losses.length > 0 && (
        <>
          <p className="font-medium">{count(losses.length, 'price')} below cost:</p>
          <ul className="max-h-48 list-disc overflow-y-auto pl-5">
            {losses.slice(0, SHOWN).map(({ channel, productCode, priceMyr, costMyr }) => (
              <li key={`${channel} ${productCode}`} className="wrap-anywhere">
                {productCode} on {channelName(channel)}: <Money value={priceMyr} currency="MYR" />
                {costMyr && (
                  <>
                    , costs <Money value={costMyr} currency="MYR" />
                  </>
                )}
              </li>
            ))}
            {losses.length > SHOWN && <li>and {losses.length - SHOWN} more</li>}
          </ul>
        </>
      )}
      <label className="flex items-center gap-2 font-medium">
        <input
          type="checkbox"
          className="size-4 accent-accent"
          checked={isConfirmed}
          onChange={(event) => onConfirm(event.target.checked)}
        />
        Save these below cost all the same
      </label>
    </div>
  );
}
