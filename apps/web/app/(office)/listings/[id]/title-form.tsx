'use client';

import { useEffect, useState } from 'react';
import { ActionForm } from '@/components/actions';
import { TextField } from '@/components/field';
import { Note } from '@/components/panel';
import { UnsavedChanges } from '@/components/unsaved-changes';
import { channelName } from '@/lib/codes';
import { type Listing, listingCalls, listingPath } from '@/lib/endpoints/listings';
import { storedContents } from '@/lib/listing-grid';
import { useReload } from '@/lib/use-api';

/** For a listing that is live on a marketplace, where nothing else can change. */
export function TitleForm({
  listing,
  onUnsaved,
}: {
  listing: Listing;
  onUnsaved: (isUnsaved: boolean) => void;
}) {
  const [base, setBase] = useState(listing);
  const [title, setTitle] = useState(listing.title);
  const isUnsaved = title.trim() !== base.title;
  const use = (stored: Listing) => {
    setBase(stored);
    setTitle(stored.title);
  };
  // As in the builder: what others saved comes in unless it would drop what was typed.
  if (listing.version > base.version && (!isUnsaved || title.trim() === listing.title)) use(listing);
  useEffect(() => onUnsaved(isUnsaved), [onUnsaved, isUnsaved]);
  const reload = useReload<Listing>(listingPath(listing.id));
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
        onSubmit={async () => {
          // Everything else goes back as it was, which the API insists on.
          const contents = { ...storedContents(base), title: title.trim() };
          const { version } = await listingCalls(listing.id).save(base.version, contents);
          setBase({ ...base, version, title: contents.title });
          return `Saved. We are telling ${there} the new title.`;
        }}
        latest={{ reload, use: (stored) => stored.version > base.version && use(stored) }}
      >
        <div className="max-w-2xl">
          <TextField
            label="Title"
            name="title"
            required
            maxLength={255}
            autoComplete="off"
            value={title}
            onChange={setTitle}
          />
        </div>
      </ActionForm>
    </>
  );
}
