'use client';

import { useEffect } from 'react';
import { ActionForm } from '@/components/actions';
import { TextField } from '@/components/field';
import { Note } from '@/components/panel';
import { UnsavedChanges } from '@/components/unsaved-changes';
import { channelName } from '@/lib/codes';
import type { Listing } from '@/lib/endpoints/listings';
import { storedContents } from '@/lib/listing-grid';
import { useListingDraft } from '@/lib/use-listing-draft';

/** For a listing that is live on a marketplace, where nothing else can change. */
export function TitleForm({
  listing,
  onUnsaved,
}: {
  listing: Listing;
  onUnsaved: (isUnsaved: boolean) => void;
}) {
  const {
    draft: title,
    isUnsaved,
    change,
    ...form
  } = useListingDraft<string>(listing, () => listing.title, {
    // Everything else goes back as it was, which the API insists on.
    contentsOf: (entered) => ({ ...storedContents(listing), title: entered.trim() }),
    draftOf: (stored) => stored.title,
  });
  useEffect(() => onUnsaved(isUnsaved), [onUnsaved, isUnsaved]);
  const there = channelName(listing.channel);
  return (
    <>
      <Note>
        Only the title can change while it is live on {there}. For anything else, start a new draft
        from this listing. Its products can only be published once this one is archived.
      </Note>
      <UnsavedChanges has={isUnsaved} />
      <ActionForm<Listing>
        submit="Save title"
        isSecondary
        isDisabled={!isUnsaved}
        onSubmit={() =>
          form.freezeFor(async () => {
            await form.save(listing);
            return `Saved. We are telling ${there} the new title.`;
          })
        }
        onDone={form.free}
        latest={form.latest}
      >
        <div className="max-w-2xl">
          <TextField
            label="Title"
            name="title"
            required
            maxLength={255}
            autoComplete="off"
            value={title}
            onChange={change}
          />
        </div>
      </ActionForm>
    </>
  );
}
