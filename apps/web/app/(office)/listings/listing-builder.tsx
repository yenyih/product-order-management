'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActionForm, sayOnNextPage, useActions } from '@/components/actions';
import { ErrorNote } from '@/components/error-note';
import { TextField } from '@/components/field';
import { LimitMeters } from '@/components/limit-meters';
import { type GridCell, ListingGrid } from '@/components/listing-grid';
import { Loaded } from '@/components/loaded';
import { OptionPicker } from '@/components/option-picker';
import { Note } from '@/components/panel';
import { UnsavedChanges } from '@/components/unsaved-changes';
import { ApiError } from '@/lib/api';
import { channelName, errorText } from '@/lib/codes';
import {
  createListing,
  type Destination,
  type Limits,
  type Listing,
  listingCalls,
  listingPath,
} from '@/lib/endpoints/listings';
import type { Channel } from '@/lib/endpoints/orders';
import {
  type OfferedProduct,
  offeredPath,
  type ProductType,
  readOffered,
} from '@/lib/endpoints/products';
import {
  addOptions,
  type Cell,
  cellAt,
  checkHere,
  contentsOf,
  type Draft,
  draftOf,
  EMPTY_DRAFT,
  isOutdated,
  keyOf,
  nameAt,
  optionsToAdd,
  removeOption,
  type Shelf,
  shelfOf,
  storedContents,
  strangersOf,
  takersIn,
  type Tier,
  toggleCell,
  toggleLine,
} from '@/lib/listing-grid';
import { violationText } from '@/lib/listing-texts';
import { useApi, useReload } from '@/lib/use-api';
import { useListingCheck } from '@/lib/use-listing-check';

interface Props {
  about: { channel: Channel; destination: Destination; productType: ProductType };
  limits: Limits;
  /** The one that is edited. Without it, a new one is made. */
  listing?: Listing;
  /** What a new one starts with. */
  copyOf?: Listing;
  /** Told whenever that changes. */
  onUnsaved?: (isUnsaved: boolean) => void;
}

/** The products of a listing, its names, and how it stands with the limits of its channel. */
export function ListingBuilder(props: Props) {
  const { channel, destination, productType } = props.about;
  const path = offeredPath({ channel, destination: destination.id, productType });
  const products = useApi<OfferedProduct[]>(path, undefined, readOffered);
  return (
    <Loaded request={products}>
      {(data) => <Editor {...props} products={data} reloadProducts={products.reload} />}
    </Loaded>
  );
}

const isRefusal = (problem: unknown) =>
  problem instanceof ApiError && problem.code === 'LISTING_INVALID';

const NOTHING_SOLD: ReadonlySet<string> = new Set();

/** What was saved last, as far as this person knows. */
interface Base {
  version: number;
  key: string;
}
const baseOf = (listing: Listing): Base => ({
  version: listing.version,
  key: keyOf(storedContents(listing)),
});

function Editor({
  about: { channel, destination, productType },
  limits,
  listing,
  copyOf,
  onUnsaved,
  products,
  reloadProducts,
}: Props & { products: OfferedProduct[]; reloadProducts: () => Promise<unknown> }) {
  const router = useRouter();
  const { reload } = useActions();
  const isLive = listing?.status === 'LIVE';
  const sold = useMemo(
    () => (isLive ? new Set(listing!.variations.map(({ product }) => product.id)) : NOTHING_SOLD),
    [isLive, listing],
  );
  const shelf = useMemo(
    () => shelfOf(products, listing?.id ?? null, sold),
    [products, listing?.id, sold],
  );
  const contentsIn = (draft: Draft) =>
    contentsOf(draft, shelf, { destination: destination.id, productType });

  const start = listing ?? copyOf;
  const [draft, setDraft] = useState(() => (start ? draftOf(start, shelf) : EMPTY_DRAFT));
  const [base, setBase] = useState<Base>(() =>
    listing ? baseOf(listing) : { version: 0, key: keyOf(contentsIn(draft)) },
  );
  const contents = contentsIn(draft);
  const key = keyOf(contents);
  const isUnsaved = key !== base.key;
  const use = (stored: Listing) => {
    setBase(baseOf(stored));
    setDraft(draftOf(stored, shelf));
  };
  // What others saved comes in as long as nothing is lost by it. Otherwise it waits: saving is then
  // refused, and says why.
  if (listing && listing.version > base.version) {
    if (!isUnsaved || keyOf(storedContents(listing)) === key) use(listing);
  }
  useEffect(() => onUnsaved?.(isUnsaved), [onUnsaved, isUnsaved]);

  // The title has no part in the check, and may still be empty.
  const { answer, error, again } = useListingCheck(
    {
      channel,
      ...contents,
      title: '-',
      tier1Name: contents.tier1Name || EMPTY_DRAFT.tier1Name,
      tier2Name: contents.tier2Name || EMPTY_DRAFT.tier2Name,
      ...(listing && { listingId: listing.id }),
    },
    products,
  );
  const [knownLimits, setKnownLimits] = useState(limits);
  if (answer && JSON.stringify(answer.limits) !== JSON.stringify(knownLimits)) {
    setKnownLimits(answer.limits);
  }
  const here = checkHere(channel, contents, shelf, knownLimits);
  // The server's word counts. Until it has answered, the same rule says it at once.
  const figures = answer ?? here;
  const isBehind = answer !== undefined && isOutdated(shelf, here, answer);
  useEffect(() => {
    // Once per answer: if the products are still the same then, nothing changes any more.
    if (isBehind) void reloadProducts();
  }, [answer, isBehind, reloadProducts]);

  const names = new Map([...shelf.byId.values()].map((offer) => [offer.productCode, offer]));
  const nameOf = (code: string) => {
    const offer = names.get(code);
    return offer ? `${offer.option1}, ${offer.option2}` : code;
  };
  const inTheWay = [
    ...(contents.title === '' ? ['It needs a title.'] : []),
    ...(contents.tier1Name === '' || contents.tier2Name === '' ? ['Both tiers need a name.'] : []),
    ...figures.violations.map((each) => violationText(each, figures, channel, nameOf)),
  ];
  const isReady = answer !== undefined && inTheWay.length === 0;

  // What is being sent must not change under it. The fields are off meanwhile, but not the grid.
  const isSending = useRef(false);
  const change = (next: Draft) => {
    if (!isSending.current) setDraft(next);
  };
  const save = async (): Promise<{ id: string; version: number }> => {
    if (!listing) return createListing(channel, contents);
    if (!isUnsaved) return { id: listing.id, version: base.version };
    const saved = await listingCalls(listing.id).save(base.version, contents);
    // So that the next step counts from here, also if reading it again fails.
    setBase({ version: saved.version, key });
    return saved;
  };
  /** Only for a new one. Never resolves, as this page is about to be left. */
  const openIt = (id: string, text: string) => {
    sayOnNextPage(text);
    router.replace(`/listings/${id}`);
    return new Promise<never>(() => {});
  };
  const saveOnly = async () => {
    isSending.current = true;
    try {
      const { id } = await save();
      if (!listing) return await openIt(id, 'Saved as a draft.');
      return isLive ? 'Saved. Buyers see the change now.' : 'The draft is saved.';
    } catch (problem) {
      lookAgainAfter(problem);
      throw problem;
    } finally {
      isSending.current = false;
    }
  };
  const saveAndPublish = async () => {
    let saved: { id: string; version: number } | undefined;
    isSending.current = true;
    try {
      saved = await save();
      const { status } = await listingCalls(saved.id).publish(saved.version);
      // On a marketplace this form is about to go, and nothing may change in it before.
      isSending.current = status !== 'LIVE';
      const text =
        status === 'LIVE'
          ? 'Published. It is live on the website.'
          : `Sent to ${channelName(channel)}. This page shows when it is live.`;
      return listing ? text : await openIt(saved.id, text);
    } catch (problem) {
      // The draft exists by now, so another try must not make a second one.
      if (!listing && saved) {
        const why = isRefusal(problem) ? 'See below what is in the way.' : errorText(problem).text;
        return openIt(saved.id, `Saved as a draft, but not published. ${why}`);
      }
      isSending.current = false;
      lookAgainAfter(problem);
      throw problem;
    }
  };
  /** The server knows something that this page doesn't. */
  const lookAgainAfter = (problem: unknown) => {
    if (!isRefusal(problem)) return;
    void reloadProducts();
    void reload();
    again();
  };

  const strangers = start ? strangersOf(start, shelf) : [];
  const verb = isLive ? 'saving' : 'publishing';
  const reloadListing = useReload<Listing>(listingPath(listing?.id ?? ''));
  return (
    <>
      <UnsavedChanges has={isUnsaved} />
      <ActionForm<Listing>
        submit={isLive ? 'Save changes' : 'Save draft'}
        onSubmit={saveOnly}
        isSecondary={!isLive}
        isDisabled={isLive ? !isUnsaved || !isReady : listing !== undefined && !isUnsaved}
        also={
          isLive
            ? undefined
            : { submit: 'Publish', onSubmit: saveAndPublish, isDisabled: !isReady }
        }
        latest={
          listing && {
            reload: reloadListing,
            // If nobody has changed it, as after a lost connection, what was entered stays.
            use: (stored) => stored.version > base.version && use(stored),
          }
        }
      >
        <Names draft={draft} onChange={(names) => change({ ...draft, ...names })} />
        {strangers.length > 0 && (
          <Note look="warning">
            Left out, as {strangers.length === 1 ? 'it is' : 'they are'} not for {destination.name}{' '}
            or of the other type: {strangers.join(', ')}. Save to keep it that way.
          </Note>
        )}
        <LimitMeters
          figures={figures}
          cheapest={nameAt(contents, shelf, figures.lowestMyr)}
          dearest={nameAt(contents, shelf, figures.highestMyr)}
        />
        <Products draft={draft} shelf={shelf} onChange={change} />
        <div aria-live="polite">
          {inTheWay.length > 0 && (
            <section
              aria-label={`In the way of ${verb}`}
              className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2"
            >
              <h3 className="font-semibold">In the way of {verb}</h3>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {inTheWay.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            </section>
          )}
        </div>
        {error !== undefined && (
          <ErrorNote
            error={error}
            onReload={() => {
              again();
              return reloadProducts();
            }}
          />
        )}
        <p role="status" className="min-h-5 text-muted">
          {answer === undefined && error === undefined
            ? 'Checking this with the server…'
            : isUnsaved && 'There are changes that are not saved.'}
        </p>
      </ActionForm>
    </>
  );
}

function Names({ draft, onChange }: { draft: Draft; onChange: (change: Partial<Draft>) => void }) {
  return (
    <div className="grid gap-3 md:grid-cols-[1fr_10rem_10rem]">
      <TextField
        label="Title"
        name="title"
        required
        maxLength={255}
        autoComplete="off"
        value={draft.title}
        onChange={(title) => onChange({ title })}
      />
      <TextField
        label="First tier name"
        name="tier1Name"
        required
        maxLength={50}
        autoComplete="off"
        value={draft.tier1Name}
        onChange={(tier1Name) => onChange({ tier1Name })}
      />
      <TextField
        label="Second tier name"
        name="tier2Name"
        required
        maxLength={50}
        autoComplete="off"
        value={draft.tier2Name}
        onChange={(tier2Name) => onChange({ tier2Name })}
      />
    </div>
  );
}

const shownOf = ({ offer, isChosen }: Cell): GridCell | null =>
  offer && {
    priceMyr: offer.priceMyr,
    isChosen,
    takenBy: offer.takenBy,
    isOffSale: !offer.onSale,
    isWrong: isChosen && !offer.canChoose,
    canToggle: isChosen || offer.canChoose,
  };

function Products({
  draft,
  shelf,
  onChange,
}: {
  draft: Draft;
  shelf: Shelf;
  onChange: (draft: Draft) => void;
}) {
  const { options1, options2 } = draft;
  const picker = (tier: Tier, submit: string, title: string) => (
    <OptionPicker
      submit={submit}
      title={title}
      options={optionsToAdd(draft, shelf, tier)}
      onAdd={(labels) => onChange(addOptions(draft, shelf, tier, labels))}
    />
  );
  return (
    <div className="space-y-2">
      <h3 className="font-semibold">Products, with their prices in MYR</h3>
      {options1.length + options2.length > 0 ? (
        <ListingGrid
          title="Products of this listing"
          rows={options1}
          columns={options2}
          corner={`${draft.tier1Name} × ${draft.tier2Name}`}
          cellAt={(option1, option2) => shownOf(cellAt(draft, shelf, option1, option2))}
          takers={takersIn(draft, shelf)}
          toggle={(option1, option2) =>
            onChange(toggleCell(draft, cellAt(draft, shelf, option1, option2)))
          }
          toggleLine={(tier, label) => onChange(toggleLine(draft, shelf, tier, label))}
          remove={(tier, label) => onChange(removeOption(draft, shelf, tier, label))}
        />
      ) : (
        <p className="rounded-lg border border-dashed border-slate-300 px-4 py-6 text-center text-muted">
          Add data options and day options. Every product that fits both comes with them.
        </p>
      )}
      <p className="text-xs text-muted">
        ✓ is in this listing, + can be added. Press a name for its whole row or column. With the
        keyboard: arrow keys move, Space chooses, Delete takes out a row or column.
        {shelf.byId.size === 0 && ' The provider has no products of this kind.'}
      </p>
      <div className="flex flex-wrap gap-2">
        {picker(1, 'Add data option', 'Data options to add')}
        {picker(2, 'Add day option', 'Day options to add')}
      </div>
    </div>
  );
}

