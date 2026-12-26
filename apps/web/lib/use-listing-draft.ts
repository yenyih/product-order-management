'use client';

import { useState } from 'react';
import { apiFetch } from './api.ts';
import { type Listing, listingCalls, listingPath } from './endpoints/listings.ts';
import * as work from './listing-draft.ts';
import { useReload } from './use-api.ts';

/**
 * What is entered in a form for `listing`, and sending it: lib/listing-draft.ts with the state of a
 * component. Without a listing there is nothing to save to yet.
 */
export function useListingDraft<D>(
  listing: Listing | undefined,
  first: () => D,
  form: work.Form<D>,
) {
  const [now, setNow] = useState(() => work.start(listing, first(), form));
  if (listing) {
    const next = work.takeIn(now, listing, form);
    if (next !== now) setNow(next);
  }
  const contents = form.contentsOf(now.draft);
  const reload = useReload<Listing>(listingPath(listing?.id ?? ''));
  const freeze = (isSending: boolean) => setNow((old) => work.freeze(old, isSending));
  const callsFor = ({ id }: Listing): work.Calls => ({
    ...listingCalls(id),
    read: () => apiFetch<Listing>(listingPath(id)),
    learn: (known) => setNow((old) => ({ ...old, known })),
  });
  return {
    draft: now.draft,
    contents,
    isUnsaved: work.isUnsaved(now.known, contents),
    /** Does nothing while it is being sent. */
    change: (draft: D) => setNow((old) => work.change(old, draft)),
    /** Does `sending` while nothing can change. After success that lasts until `free`. */
    freezeFor: async <T>(sending: () => Promise<T>): Promise<T> => {
      freeze(true);
      try {
        return await sending();
      } catch (problem) {
        freeze(false);
        throw problem;
      }
    },
    /** Once the page has read what became of it, or has failed to. */
    free: () => freeze(false),
    save: async (stored: Listing) => {
      await work.save(now.known, contents, stored.status, callsFor(stored));
    },
    /** Saves first. */
    publish: async (stored: Listing) => {
      const calls = callsFor(stored);
      return work.publish(await work.save(now.known, contents, stored.status, calls), calls);
    },
    /** For `ActionForm`. */
    latest: listing && {
      reload,
      use: (stored: Listing) => setNow((old) => work.takeIn(old, stored, form, true)),
    },
  };
}
