'use client';

import Link from 'next/link';
import { useCallback, useState } from 'react';
import { ActionArea, ActionForm } from '@/components/actions';
import { Button } from '@/components/button';
import { LimitMeters } from '@/components/limit-meters';
import { ListingTable } from '@/components/listing-grid';
import { Loaded } from '@/components/loaded';
import { LookAgain } from '@/components/look-again';
import { Facts, PageHead, Panel } from '@/components/panel';
import { StatusBadge, Time } from '@/components/values';
import { channelName } from '@/lib/codes';
import { type Listing, listingCalls, listingPath } from '@/lib/endpoints/listings';
import { isMoving, LISTING_STATUS, marketplaceState, PRODUCT_TYPES } from '@/lib/listing-texts';
import { useCan } from '@/lib/permissions';
import { useApi } from '@/lib/use-api';
import { ListingBuilder } from '../listing-builder';
import { ListingState } from '../listing-state';
import { OffSaleProducts } from './off-sale';
import { PriceTroubles } from './price-troubles';
import { TitleForm } from './title-form';
import { WholeListing } from './whole-listing';

export function ListingPage({ id }: { id: string }) {
  const listing = useApi<Listing>(listingPath(id));
  const isWaiting = !!listing.data && isMoving(listing.data);
  // Each round of looking again has an end. `ended` is the last one that did.
  const [round, setRound] = useState(1);
  const [ended, setEnded] = useState(0);
  const stop = useCallback(() => setEnded(round), [round]);
  // What it waited for has come. The next thing to wait for has a round of its own.
  if (!isWaiting && ended === round) setRound(round + 1);
  const looking: Looking = {
    isWaiting,
    hasStopped: ended === round,
    start: () => {
      setRound(round + 1);
      void listing.reload();
    },
  };
  return (
    <ActionArea reload={listing.reload}>
      <p className="mb-2">
        <Link href="/listings">All listings</Link>
      </p>
      <Loaded request={listing}>{(data) => <ListingView listing={data} looking={looking} />}</Loaded>
      <LookAgain key={round} isWaiting={isWaiting} onStop={stop} />
    </ActionArea>
  );
}

/** Whether the page waits for something, and looks for it by itself. */
interface Looking {
  isWaiting: boolean;
  hasStopped: boolean;
  start: () => void;
}

type Mode = 'EVERYTHING' | 'TITLE' | 'NOTHING';
const modeOf = ({ actions }: Listing): Mode =>
  actions.includes('EDIT') ? 'EVERYTHING' : actions.includes('EDIT_TITLE') ? 'TITLE' : 'NOTHING';

function ListingView({ listing, looking }: { listing: Listing; looking: Looking }) {
  const { title, status, channel, destination, productType, limits } = listing;
  const [isUnsaved, setIsUnsaved] = useState(false);
  // If someone else publishes or archives it meanwhile, what was entered here stays to be seen.
  const now = modeOf(listing);
  const [mode, setMode] = useState(now);
  if (mode !== now && !isUnsaved) setMode(now);
  const drop = useCallback(() => setIsUnsaved(false), []);
  return (
    <>
      <PageHead title={title}>
        <StatusBadge labels={LISTING_STATUS} status={status} testId="listing-status" />
        <span className="text-muted">
          {channelName(channel)} · {destination.name} · {PRODUCT_TYPES[productType]}
        </span>
      </PageHead>
      <div className="space-y-4">
        {(listing.marketplace !== null || listing.limitBreach) && (
          <Standing listing={listing} looking={looking} />
        )}
        <Panel title={status === 'DRAFT' ? 'Draft' : 'Products and limits'}>
          {mode === 'EVERYTHING' ? (
            <ListingBuilder
              about={{ channel, destination, productType }}
              limits={limits}
              listing={listing}
              onUnsaved={setIsUnsaved}
            />
          ) : (
            <div className="space-y-4">
              {mode === 'TITLE' && <TitleForm listing={listing} onUnsaved={setIsUnsaved} />}
              <Contents listing={listing} />
            </div>
          )}
        </Panel>
        <WholeListing listing={listing} isUnsaved={isUnsaved} onArchived={drop} />
        <Panel title={status === 'DRAFT' ? 'What buyers will read' : 'What buyers read'}>
          <p className="max-w-3xl whitespace-pre-line">{listing.description}</p>
        </Panel>
      </div>
    </>
  );
}

/** How it stands at the marketplace, and what can be done about that. */
function Standing({ listing, looking }: { listing: Listing; looking: Looking }) {
  const { id, channel, status, marketplace, actions } = listing;
  const canEdit = useCan('listings.edit');
  const state = marketplaceState(listing);
  const there = channelName(channel);
  return (
    <Panel title={channel === 'WEBSITE' ? 'On the website' : `At ${there}`}>
      <div className="space-y-3">
        <ListingState listing={listing} />
        {listing.limitBreach && (
          <p className="max-w-3xl">
            Its prices have to come back within the limit. Or sell its products in a new listing.
          </p>
        )}
        {state?.advice && (
          <p className="max-w-3xl">
            {state.needsStaff && !canEdit && marketplace?.status === 'FAILED'
              ? 'Operations or an admin settles this.'
              : state.advice}
          </p>
        )}
        {looking.isWaiting &&
          (looking.hasStopped ? (
            <div className="flex flex-wrap items-center gap-2 text-muted">
              <p>This page no longer looks by itself, so this may be old.</p>
              <Button onClick={looking.start}>Reload</Button>
            </div>
          ) : (
            <p className="text-muted">This page looks again every few seconds, for 10 minutes.</p>
          ))}
        <OffSaleProducts listing={listing} canEdit={canEdit} />
        <PriceTroubles listing={listing} canEdit={canEdit} />
        <Facts
          facts={[
            [`Item at ${there}`, marketplace?.itemId],
            ['Changed', <Time key="changed" value={listing.updatedAt} />],
          ]}
        />
        {actions.includes('SYNC') && (
          <ActionForm
            submit={status === 'PUBLISHING' ? 'Try again' : `Tell ${there} again`}
            onSubmit={async () => {
              await listingCalls(id).sync();
              return `We are telling ${there} again. This page shows how it went.`;
            }}
          />
        )}
      </div>
    </Panel>
  );
}

/** What it sells, to look at. */
function Contents({ listing }: { listing: Listing }) {
  const { variations, options1, options2, tier1Name, tier2Name } = listing;
  const byPair = new Map(
    variations.map((each) => [JSON.stringify([each.option1, each.option2]), each]),
  );
  const nameAt = (priceMyr: string | null) => {
    const found = variations.find((each) => each.priceMyr === priceMyr);
    return found && `${found.option1}, ${found.option2}`;
  };
  return (
    <>
      <LimitMeters
        figures={listing}
        cheapest={nameAt(listing.lowestMyr)}
        dearest={nameAt(listing.highestMyr)}
      />
      <h3 className="font-semibold">Products, with their prices in MYR</h3>
      <ListingTable
        title="Products of this listing"
        rows={options1}
        columns={options2}
        corner={`${tier1Name} × ${tier2Name}`}
        cellAt={(option1, option2) => {
          const found = byPair.get(JSON.stringify([option1, option2]));
          if (!found) return null;
          const { priceMyr, product } = found;
          return { priceMyr, isChosen: true, isOffSale: !product.onSale };
        }}
      />
    </>
  );
}
