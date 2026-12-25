'use client';

import Link from 'next/link';
import { ActionDialog, useActions } from '@/components/actions';
import { Button } from '@/components/button';
import { TextField } from '@/components/field';
import { Badge, Money, StatusBadge } from '@/components/values';
import { channelName } from '@/lib/codes';
import type { Channel } from '@/lib/endpoints/orders';
import { type PriceRow, sendPricesAgain } from '@/lib/endpoints/prices';
import { count } from '@/lib/format';
import { LISTING_STATUS } from '@/lib/listing-texts';
import { useCan } from '@/lib/permissions';
import * as prices from '@/lib/price-edits';
import { PUSH_STATUS } from '@/lib/price-texts';

export function ProductCell({ row: { name, productCode, onSale } }: { row: PriceRow }) {
  return (
    <div className="min-w-36 sm:min-w-52">
      <p className="font-medium">{name}</p>
      <p data-testid="product-code" className="text-xs text-muted wrap-anywhere">
        {productCode}
      </p>
      {!onSale && <Badge label={['Off sale at the provider', 'warning']} />}
    </div>
  );
}

/** Our own price in place of the default. Nothing is sent before "Save prices". */
export function Override({
  row,
  edit,
  isFrozen,
  onChange,
}: {
  row: PriceRow;
  edit: prices.Edit | undefined;
  isFrozen: boolean;
  onChange: (update: prices.Update) => void;
}) {
  const { productId, name, overrideMyr } = row;
  const standing = edit && prices.standingOf(edit);
  const isRemoved = standing?.change?.overrideMyr === null;
  return (
    <div className="w-32 space-y-1 sm:w-40">
      <TextField
        label={`Override for ${name}`}
        isLabelHidden
        inputMode="decimal"
        autoComplete="off"
        placeholder="None"
        disabled={isFrozen}
        value={edit ? (edit.next ?? '') : (overrideMyr ?? '')}
        error={standing?.problem}
        onChange={(text) => onChange((edits) => prices.typeIn(edits, row, text))}
      />
      <div className="flex flex-wrap gap-x-3 text-xs">
        {overrideMyr !== null && !isRemoved && (
          <TextButton
            isDisabled={isFrozen}
            label={`Remove override of ${name}`}
            onClick={() => onChange((edits) => prices.remove(edits, row))}
          >
            Remove override
          </TextButton>
        )}
        {standing?.isPending && (
          <TextButton
            isDisabled={isFrozen}
            label={`Undo ${name}`}
            onClick={() => onChange((edits) => prices.undo(edits, productId))}
          >
            Undo
          </TextButton>
        )}
      </div>
      {isRemoved && <p className="text-xs">The override is removed when you save.</p>}
      {standing?.isOvertaken && (
        <p className="text-xs font-medium text-amber-900">
          <Overtaken by={overrideMyr} />
        </p>
      )}
    </div>
  );
}

/** `by`: the override that someone else has set, or null if they have removed it. */
export function Overtaken({ by }: { by: string | null }) {
  return (
    <>
      Someone else has{' '}
      {by === null ? (
        'removed the override'
      ) : (
        <>
          set it to <Money value={by} currency="MYR" />
        </>
      )}{' '}
      since. Saving yours replaces that.
    </>
  );
}

/** Small, for use inside a table. `label` says what it is about. */
export function TextButton({
  label,
  isDisabled,
  onClick,
  children,
}: {
  label: string;
  isDisabled: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={isDisabled}
      onClick={onClick}
      className="min-h-6 rounded text-accent hover:underline disabled:opacity-60"
    >
      {children}
    </button>
  );
}

/** What it sells at, what it will, and how that stands at the marketplace. */
export function PriceCell({
  row,
  edit,
  channel,
}: {
  row: PriceRow;
  edit: prices.Edit | undefined;
  channel: Channel;
}) {
  const { priceMyr, isBelowCost, push, listing } = row;
  const { open } = useActions();
  const canEdit = useCan('prices.edit');
  const next = edit && prices.standingOf(edit).price;
  const there = channelName(channel);
  const isHeldBack = push?.status === 'PENDING' && listing?.limitBreach;
  return (
    <div className="min-w-40 space-y-1">
      <p className="font-medium">
        <Money value={priceMyr} currency="MYR" />
      </p>
      {next && next !== priceMyr && (
        <p className="text-xs">
          <strong>
            <Money value={next} currency="MYR" />
          </strong>{' '}
          once saved
        </p>
      )}
      {isBelowCost && <Badge label={['Below cost', 'bad']} />}
      {push && (
        <div>
          {isHeldBack ? (
            <Badge label={['Held back', 'warning']} />
          ) : (
            <StatusBadge labels={PUSH_STATUS} status={push.status} />
          )}
          {push.status !== 'SYNCED' && push.lastAcceptedMyr && (
            <p className="mt-0.5 text-xs text-muted">
              {there} has <Money value={push.lastAcceptedMyr} currency="MYR" />
            </p>
          )}
          {push.error && (
            <p className="mt-0.5 text-xs wrap-anywhere">
              <span className="text-muted">Message: </span>
              {push.error}
            </p>
          )}
        </div>
      )}
      {/* The API sends them for no other listing. */}
      {push?.status === 'FAILED' && listing?.status === 'LIVE' && !listing.limitBreach && canEdit && (
        <Button onClick={() => open(<SendAgainDialog listing={listing} there={there} />)}>
          Send again
        </Button>
      )}
    </div>
  );
}

function SendAgainDialog({
  listing: { id, title },
  there,
}: {
  listing: { id: string; title: string };
  there: string;
}) {
  return (
    <ActionDialog
      title={`Send the prices to ${there} again?`}
      submit="Send again"
      onSubmit={async () => {
        const { queued } = await sendPricesAgain(id);
        return `${count(queued, 'price')} of “${title}” on ${queued === 1 ? 'its' : 'their'} way to ${there} again.`;
      }}
    >
      <p>
        This sends every price of <strong className="wrap-anywhere">{title}</strong> that {there} did
        not take. Settle what the message names first, or it may happen again.
      </p>
    </ActionDialog>
  );
}

/** Where buyers find it. */
export function ListingCell({ row: { listing }, channel }: { row: PriceRow; channel: Channel }) {
  if (!listing) return <span className="whitespace-nowrap text-muted">Not listed</span>;
  const { id, title, status, limitBreach } = listing;
  return (
    <div className="min-w-44 space-y-1">
      <Link href={`/listings/${id}`} className="wrap-anywhere">
        {title}
      </Link>
      {status !== 'LIVE' && (
        <p>
          <StatusBadge labels={LISTING_STATUS} status={status} />
        </p>
      )}
      {limitBreach && (
        <p>
          <Badge label={['Over the limit', 'bad']} />
          {channel !== 'WEBSITE' && (
            <span className="block text-xs text-red-800">Its new prices are held back</span>
          )}
        </p>
      )}
    </div>
  );
}
