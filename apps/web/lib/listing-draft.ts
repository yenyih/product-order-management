import { ApiError, withQuery } from './api.ts';
import { errorText } from './codes.ts';
import type { Contents, Listing, ListingStatus } from './endpoints/listings.ts';
import type { Channel } from './endpoints/orders.ts';
import { keyOf, storedContents } from './listing-grid.ts';

// What a form for a listing knows: what is entered, what the server has, and what was sent. Without
// React, which use-listing-draft.ts adds.

/** What the server has, as far as this person knows. */
export interface Known {
  version: number;
  /** Of its contents, by `keyOf`. */
  key: string;
  /**
   * Of contents that were sent, and that the server may have taken without this page seeing it. If
   * they are what is stored now, nobody else has changed anything.
   */
  unsure: readonly string[];
}

/** `D`: what is entered. */
export interface Work<D> {
  draft: D;
  known: Known;
  /** What is being sent must not change under it. */
  isSending: boolean;
}

/** How what is entered in a form becomes contents, and back. */
export interface Form<D> {
  contentsOf: (draft: D) => Contents;
  draftOf: (stored: Listing) => D;
}

const knownOf = (stored: Listing): Known => ({
  version: stored.version,
  key: keyOf(storedContents(stored)),
  unsure: [],
});

export const start = <D>(listing: Listing | undefined, draft: D, form: Form<D>): Work<D> => ({
  draft,
  known: listing
    ? knownOf(listing)
    : { version: 0, key: keyOf(form.contentsOf(draft)), unsure: [] },
  isSending: false,
});

/** What was sent and is on the screen still doesn't count, as it may be saved. */
export const isUnsaved = ({ key, unsure }: Known, contents: Contents): boolean => {
  const now = keyOf(contents);
  return now !== key || unsure.some((sent) => sent !== now);
};

export const change = <D>(work: Work<D>, draft: D): Work<D> =>
  work.isSending ? work : { ...work, draft };

/** While something is sent, and until the page has read what became of it. */
export const freeze = <D>(work: Work<D>, isSending: boolean): Work<D> => ({ ...work, isSending });

/**
 * Takes in what the server has now. What was entered stays if the server has what this person sent.
 * What others saved comes in as long as nothing is lost by it. Otherwise it waits until someone has
 * asked for it: saving is refused until then, and says why.
 */
export function takeIn<D>(work: Work<D>, stored: Listing, form: Form<D>, isAsked = false): Work<D> {
  const { draft, known } = work;
  if (stored.version <= known.version) return work;
  const next = knownOf(stored);
  const contents = form.contentsOf(draft);
  if (known.unsure.includes(next.key) || next.key === keyOf(contents)) {
    return { ...work, known: next };
  }
  if (!isAsked && isUnsaved(known, contents)) return work;
  return { ...work, known: next, draft: form.draftOf(stored) };
}

// ---------------------------------------------------------------- Sending

export interface Calls {
  save: (version: number, contents: Contents) => Promise<{ version: number }>;
  publish: (version: number) => Promise<{ status: ListingStatus }>;
  read: () => Promise<Listing>;
  /** Told whenever something new is known, also if it then fails. */
  learn: (known: Known) => void;
}

/** Whether the server may have done it all the same. */
const isUnanswered = (problem: unknown): problem is ApiError =>
  problem instanceof ApiError && (problem.status === 0 || problem.status >= 500);

/**
 * After a refusal because the version is an old one: what is stored, if it is what this person sent
 * before. Otherwise someone else has changed it, and `problem` says so.
 */
async function ownOf(known: Known, problem: unknown, calls: Calls): Promise<Listing> {
  const isOld = problem instanceof ApiError && problem.code === 'VERSION_CHANGED';
  if (!isOld || known.unsure.length === 0) throw problem;
  const stored = await calls.read();
  if (!known.unsure.includes(knownOf(stored).key)) throw problem;
  return stored;
}

const movedOn = () =>
  new ApiError(
    409,
    'LISTING_MOVED_ON',
    'The listing has moved on since your last try. Reload to see how it stands now. What you ' +
      'entered stays here',
  );

/** Saves `contents` if that is needed. `status`: the one that this person sees. */
export async function save(
  known: Known,
  contents: Contents,
  status: ListingStatus,
  calls: Calls,
): Promise<Known> {
  if (!isUnsaved(known, contents)) return known;
  const key = keyOf(contents);
  let version: number;
  try {
    ({ version } = await calls.save(known.version, contents));
  } catch (problem) {
    if (isUnanswered(problem)) {
      calls.learn({ ...known, unsure: [...known.unsure, key] });
      throw problem;
    }
    const stored = await ownOf(known, problem, calls);
    // Saving a draft is one thing, and changing what buyers see another.
    if (stored.status !== status) throw movedOn();
    const next = knownOf(stored);
    calls.learn(next);
    // It is not unsure of anything any more, so this ends here.
    return save(next, contents, status, calls);
  }
  // So that the next step counts from here, also if reading it again fails.
  const next = { version, key, unsure: [] };
  calls.learn(next);
  return next;
}

/** Publishes what is saved. */
export async function publish(known: Known, calls: Calls): Promise<{ status: ListingStatus }> {
  // Until the page has read it again, it shows the listing as it was before.
  const sent = { ...known, unsure: [...known.unsure, known.key] };
  try {
    const published = await calls.publish(known.version);
    calls.learn(sent);
    return published;
  } catch (problem) {
    if (isUnanswered(problem)) {
      calls.learn(sent);
      throw problem;
    }
    await ownOf(known, problem, calls);
    throw movedOn();
  }
}

/** For a new listing: without an answer it may be there, and another try would make a second one. */
export function perhapsCreated(problem: unknown, channel: Channel, title: string): unknown {
  if (!isUnanswered(problem)) return problem;
  return new ApiError(
    problem.status,
    'PERHAPS_CREATED',
    'It isn’t certain whether the draft was saved. Look for it in the list first. If it is there, ' +
      'go on with that one: saving here again would make a second one',
    withQuery('/listings', { channel, status: 'DRAFT', search: title.slice(0, 100).trim() }),
  );
}

/** What to say of a new draft that was saved, if publishing it then ended with `problem`. */
export function savedOnly(problem: unknown): string {
  if (isUnanswered(problem)) {
    return 'Saved as a draft. It isn’t certain whether it was published: this page shows how it stands.';
  }
  const why =
    problem instanceof ApiError && problem.code === 'LISTING_INVALID'
      ? 'See below what is in the way.'
      : errorText(problem).text;
  return `Saved as a draft, but not published. ${why}`;
}
