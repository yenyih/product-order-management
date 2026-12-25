import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api.ts';
import type { Contents, Listing } from './endpoints/listings.ts';
import * as work from './listing-draft.ts';

/** Only the title is entered, which is enough to tell contents apart. */
const contentsOf = (title: string): Contents => ({
  destination: 'cn',
  productType: 'DAILY_PACK',
  title,
  tier1Name: 'Data',
  tier2Name: 'Days',
  options1: [],
  options2: [],
  variations: [],
});
const form: work.Form<string> = { contentsOf, draftOf: ({ title }) => title };
const stored = (version: number, title: string, change: Partial<Listing> = {}) =>
  ({
    ...contentsOf(title),
    destination: { id: 'cn', name: 'China' },
    version,
    status: 'DRAFT',
    ...change,
  }) as Listing;
const LOST = new ApiError(0, 'NO_CONNECTION', 'The server could not be reached.');
const BUSY = new ApiError(503, 'BUSY', 'Too many changes at once. Try again in a moment');
const OLD = new ApiError(409, 'VERSION_CHANGED', 'Someone else has changed this listing');

/** A server with one listing, and a person with a form for it, who has seen version 1. */
function setUp(entered: string) {
  let listing = stored(1, 'Old');
  let mine = work.change(work.start(listing, 'Old', form), entered);
  let isLosing = false;
  const answer = <T>(value: T): T => {
    if (!isLosing) return value;
    isLosing = false;
    throw LOST;
  };
  const check = (version: number) => {
    if (version !== listing.version) throw OLD;
  };
  const calls = {
    save: vi.fn(async (version: number, { title }: Contents) => {
      check(version);
      listing = stored(version + 1, title, { status: listing.status });
      return answer({ version: listing.version });
    }),
    publish: vi.fn(async (version: number) => {
      check(version);
      listing = stored(version + 1, listing.title, { status: 'PUBLISHING' });
      return answer({ status: listing.status });
    }),
    read: vi.fn(async () => listing),
    learn: (known: work.Known) => {
      mine = { ...mine, known };
    },
  };
  return {
    calls,
    mine: () => mine,
    listing: () => listing,
    isUnsaved: () => work.isUnsaved(mine.known, contentsOf(mine.draft)),
    loseNextAnswer: () => (isLosing = true),
    type: (title: string) => (mine = work.change(mine, title)),
    save: () => work.save(mine.known, contentsOf(mine.draft), 'DRAFT', calls),
    publish: () => work.publish(mine.known, calls),
    /** What the page reads by itself, or because the person asks for it. */
    look: (isAsked: boolean) => (mine = work.takeIn(mine, listing, form, isAsked)),
    someoneElseSaves: (title: string, change: Partial<Listing> = {}) =>
      (listing = stored(listing.version + 1, title, { status: listing.status, ...change })),
  };
}

describe('after a save whose answer was lost, and more typing', () => {
  const lost = async () => {
    const person = setUp('First');
    person.loseNextAnswer();
    await expect(person.save()).rejects.toBe(LOST);
    expect(person.listing()).toMatchObject({ version: 2, title: 'First' });
    person.type('Second');
    return person;
  };

  it.each([
    ['Reload', true],
    ['a look by the page itself', false],
  ])('%s keeps what was typed', async (_, isAsked) => {
    const person = await lost();
    person.look(isAsked);
    expect(person.mine()).toMatchObject({ draft: 'Second', known: { version: 2, unsure: [] } });
    expect(person.isUnsaved()).toBe(true);
    await person.save();
    expect(person.listing()).toMatchObject({ version: 3, title: 'Second' });
    expect(person.isUnsaved()).toBe(false);
  });

  it('Save goes on from what was saved', async () => {
    const person = await lost();
    await expect(person.save()).resolves.toMatchObject({ version: 3 });
    expect(person.listing()).toMatchObject({ version: 3, title: 'Second' });
    expect(person.isUnsaved()).toBe(false);
  });

  it('Save sends nothing twice that is stored already', async () => {
    const person = await lost();
    person.type('First');
    await expect(person.save()).resolves.toMatchObject({ version: 2 });
    expect(person.listing().version).toBe(2);
  });

  it('typing the old contents again is a change too', async () => {
    const person = await lost();
    person.type('Old');
    expect(person.isUnsaved()).toBe(true);
    person.look(false);
    expect(person.mine().draft).toBe('Old');
    expect(person.isUnsaved()).toBe(true);
  });

  it('a second lost answer changes nothing about that', async () => {
    const person = await lost();
    person.calls.save.mockRejectedValueOnce(LOST);
    await expect(person.save()).rejects.toBe(LOST);
    person.type('Third');
    // It is the first one that was stored.
    person.look(true);
    expect(person.mine()).toMatchObject({ draft: 'Third', known: { version: 2 } });
  });

  it('a change by someone else is still told, and only Reload takes it in', async () => {
    const person = await lost();
    person.someoneElseSaves('Theirs');
    await expect(person.save()).rejects.toBe(OLD);
    person.look(false);
    expect(person.mine().draft).toBe('Second');
    person.look(true);
    expect(person.mine()).toMatchObject({ draft: 'Theirs', known: { version: 3 } });
  });

  it('says that the server can’t be reached, not that someone else has saved', async () => {
    const person = await lost();
    person.calls.read.mockRejectedValueOnce(LOST);
    await expect(person.save()).rejects.toBe(LOST);
    expect(person.mine().draft).toBe('Second');
  });

  it('never changes what buyers see for someone who sees a draft', async () => {
    const person = await lost();
    person.someoneElseSaves('First', { status: 'LIVE' });
    await expect(person.save()).rejects.toMatchObject({ code: 'LISTING_MOVED_ON' });
    // Also not at the second try.
    await expect(person.save()).rejects.toMatchObject({ code: 'LISTING_MOVED_ON' });
    expect(person.listing().title).toBe('First');
    person.look(true);
    expect(person.mine()).toMatchObject({ draft: 'Second', known: { version: 3 } });
  });
});

describe('without a lost answer', () => {
  it('a change by someone else is told without another look', async () => {
    const person = setUp('Mine');
    person.someoneElseSaves('Theirs');
    await expect(person.save()).rejects.toBe(OLD);
    expect(person.calls.read).not.toHaveBeenCalled();
    person.look(false);
    expect(person.mine().draft).toBe('Mine');
    person.look(true);
    expect(person.mine().draft).toBe('Theirs');
  });

  it('it comes in by itself if nothing was entered', () => {
    const person = setUp('Old');
    person.someoneElseSaves('Theirs');
    person.look(false);
    expect(person.mine().draft).toBe('Theirs');
  });

  it('a refusal is not taken for a lost answer', async () => {
    const person = setUp('Mine');
    const refusal = new ApiError(400, 'INVALID_INPUT', 'No');
    person.calls.save.mockRejectedValueOnce(refusal);
    await expect(person.save()).rejects.toBe(refusal);
    expect(person.mine().known.unsure).toEqual([]);
  });
});

describe('publishing', () => {
  it.each([
    ['was answered, but not read again', false],
    ['was not answered', true],
  ])('that %s is this person’s own doing', async (_, isLost) => {
    const person = setUp('Old');
    if (isLost) person.loseNextAnswer();
    await person.publish().catch((problem: unknown) => expect(problem).toBe(LOST));
    expect(person.listing()).toMatchObject({ version: 2, status: 'PUBLISHING' });
    // It is all saved, so there is nothing to ask about before leaving.
    expect(person.isUnsaved()).toBe(false);
    await expect(person.publish()).rejects.toMatchObject({ code: 'LISTING_MOVED_ON' });
    person.type('More');
    await expect(person.save()).rejects.toMatchObject({ code: 'LISTING_MOVED_ON' });
    person.look(true);
    expect(person.mine()).toMatchObject({ draft: 'More', known: { version: 2, unsure: [] } });
  });

  it('can be repaired if the marketplace refused before the page looked', async () => {
    const person = setUp('Old');
    await person.publish();
    // The marketplace’s refusal makes it a draft again, with the same version.
    Object.assign(person.listing(), { status: 'DRAFT' });
    person.type('Repaired');
    await expect(person.save()).resolves.toMatchObject({ version: 3 });
    expect(person.listing().title).toBe('Repaired');
  });

  it('by someone else is told as such', async () => {
    const person = setUp('Old');
    person.someoneElseSaves('Old', { status: 'LIVE' });
    await expect(person.publish()).rejects.toBe(OLD);
  });
});

describe('while it is being sent', () => {
  it('nothing changes, and afterwards everything can', () => {
    const before = work.start(stored(1, 'Old'), 'Old', form);
    const sending = work.freeze(before, true);
    expect(work.change(sending, 'New').draft).toBe('Old');
    // From a draft to a draft, as after a refusal by the marketplace.
    const read = work.takeIn(sending, stored(2, 'Old'), form);
    expect(work.change(read, 'New').draft).toBe('Old');
    expect(work.change(work.freeze(read, false), 'New').draft).toBe('New');
  });
});

describe('a new listing without an answer', () => {
  it('may be there, and says where to look', () => {
    const problem = work.perhapsCreated(LOST, 'SHOPEE', 'A & B') as ApiError;
    expect(problem).toMatchObject({ code: 'PERHAPS_CREATED', status: 0 });
    expect(problem.details).toBe('/listings?channel=SHOPEE&status=DRAFT&search=A+%26+B');
  });

  it.each([0, 500, 503])('says that it isn’t certain, also with %i', (status) => {
    const problem = new ApiError(status, 'NO_ANSWER', 'The server is not working right now.');
    expect(work.perhapsCreated(problem, 'SHOPEE', 'A')).toMatchObject({
      message: expect.stringMatching(/^It isn’t certain whether the draft was saved/) as string,
    });
  });

  it('keeps any other error, also that too many asked at once', () => {
    expect(work.perhapsCreated(OLD, 'SHOPEE', 'A')).toBe(OLD);
    expect(work.perhapsCreated(BUSY, 'SHOPEE', 'A')).toBe(BUSY);
  });
});

describe('a draft that was saved, and then published with it', () => {
  it('is only called not published if that was refused', () => {
    const refused = new ApiError(409, 'LISTING_INVALID', 'Not valid');
    expect(work.savedOnly(refused)).toBe(
      'Saved as a draft, but not published. See below what is in the way.',
    );
    const taken = new ApiError(409, 'SOMETHING', 'In words');
    expect(work.savedOnly(taken)).toBe('Saved as a draft, but not published. In words.');
    expect(work.savedOnly(BUSY)).toBe(
      'Saved as a draft, but not published. Too many changes at once. Try again in a moment.',
    );
  });

  it.each([0, 500])('may be published if the answer was lost: %i', (status) => {
    const text = work.savedOnly(new ApiError(status, 'NO_ANSWER', 'No answer.'));
    expect(text).toMatch(/^Saved as a draft\. It isn’t certain whether it was published/);
    expect(text).not.toContain('not published');
  });
});
