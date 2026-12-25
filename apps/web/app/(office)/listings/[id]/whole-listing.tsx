'use client';

import Link from 'next/link';
import { useState } from 'react';
import { ActionDialog, useActions } from '@/components/actions';
import { Button } from '@/components/button';
import { Panel } from '@/components/panel';
import { ApiError } from '@/lib/api';
import { channelName } from '@/lib/codes';
import { type Listing, listingCalls, listingPath } from '@/lib/endpoints/listings';
import { count } from '@/lib/format';
import { useCan } from '@/lib/permissions';
import { useReload } from '@/lib/use-api';

/** What can be done with the listing as a whole. */
export function WholeListing({
  listing,
  isUnsaved,
  onArchived,
}: {
  listing: Listing;
  isUnsaved: boolean;
  onArchived: () => void;
}) {
  const { open } = useActions();
  const canEdit = useCan('listings.edit');
  if (!canEdit) return null;
  const { id, status, actions } = listing;
  return (
    <Panel title="The whole listing">
      <div className="flex flex-wrap items-center gap-2">
        {/* A draft can still be changed itself. */}
        {status !== 'DRAFT' && (
          <Link
            href={`/listings/new?from=${id}`}
            className="inline-flex min-h-9 items-center rounded-md border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-800 hover:bg-slate-100 hover:no-underline"
          >
            Start a new draft from this
          </Link>
        )}
        {actions.includes('ARCHIVE') && (
          <Button
            onClick={() =>
              open(<ArchiveDialog listing={listing} isUnsaved={isUnsaved} onArchived={onArchived} />)
            }
          >
            Archive
          </Button>
        )}
      </div>
    </Panel>
  );
}

/** Nothing was entered here that could be lost, which is what the text for editing is about. */
function changedMeanwhile(error: unknown): never {
  if (!(error instanceof ApiError) || error.code !== 'VERSION_CHANGED') throw error;
  const text = 'Someone else has changed this listing meanwhile. Reload to see it, then decide again';
  throw new ApiError(error.status, 'LISTING_CHANGED', text);
}

function ArchiveDialog({
  listing,
  isUnsaved,
  onArchived,
}: {
  listing: Listing;
  isUnsaved: boolean;
  onArchived: () => void;
}) {
  const { close } = useActions();
  const [shown, setShown] = useState(listing);
  const { id, version, title, channel, status, marketplace, variationCount } = shown;
  const reload = useReload<Listing>(listingPath(id));
  const there = channelName(channel);
  const isSelling = status === 'LIVE' || status === 'PUBLISHING';
  // As the API sees it: anything that was ever sent may be there.
  const mayBeThere =
    channel !== 'WEBSITE' && (status !== 'DRAFT' || marketplace !== null);
  return (
    <ActionDialog
      title="Archive this listing?"
      submit="Archive"
      isDangerous
      onSubmit={async () => {
        await listingCalls(id).archive(version).catch(changedMeanwhile);
        onArchived();
        return mayBeThere
          ? `Archived. We are taking it off sale at ${there}, and this page shows when that is done.`
          : 'Archived.';
      }}
      latest={{
        reload,
        use: (now) => (now.status === 'ARCHIVED' ? close() : setShown(now)),
      }}
    >
      <p>
        <strong className="wrap-anywhere">{title}</strong>
      </p>
      <ul className="list-disc space-y-1 pl-5">
        {isSelling && (
          <li>
            Its {count(variationCount, 'product')} {variationCount === 1 ? 'is' : 'are'} free for
            other listings at once.
          </li>
        )}
        {status === 'LIVE' && channel === 'WEBSITE' && (
          <li>Buyers no longer find it on the website.</li>
        )}
        {mayBeThere && (
          <li>
            After that we take it off sale at {there}. Until {there} has done so, buyers may still
            find it there.
          </li>
        )}
        {isUnsaved && <li>Your unsaved changes are dropped.</li>}
        <li>This is final. To sell the same again, start a new draft from it.</li>
      </ul>
    </ActionDialog>
  );
}
