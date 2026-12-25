'use client';

import Link from 'next/link';
import { useState } from 'react';
import { ActionArea } from '@/components/actions';
import { LimitMeters } from '@/components/limit-meters';
import { ListingTable } from '@/components/listing-grid';
import { Loaded } from '@/components/loaded';
import { LookAgain } from '@/components/look-again';
import { PageHead, Panel } from '@/components/panel';
import { StatusBadge } from '@/components/values';
import { channelName } from '@/lib/codes';
import { type Listing, listingPath } from '@/lib/endpoints/listings';
import { LISTING_STATUS, PRODUCT_TYPES } from '@/lib/listing-texts';
import { useApi } from '@/lib/use-api';
import { ListingBuilder } from '../listing-builder';

export function ListingPage({ id }: { id: string }) {
  const listing = useApi<Listing>(listingPath(id));
  return (
    <ActionArea reload={listing.reload}>
      <p className="mb-2">
        <Link href="/listings">All listings</Link>
      </p>
      <Loaded request={listing}>{(data) => <ListingView listing={data} />}</Loaded>
      <LookAgain isWaiting={listing.data?.marketplace?.status === 'PENDING'} />
    </ActionArea>
  );
}

function ListingView({ listing }: { listing: Listing }) {
  const { title, status, channel, destination, productType, limits } = listing;
  const [isUnsaved, setIsUnsaved] = useState(false);
  // If someone else publishes or archives it meanwhile, what was entered here stays to be seen.
  const canEdit = listing.actions.includes('EDIT') || isUnsaved;
  return (
    <>
      <PageHead title={title}>
        <StatusBadge labels={LISTING_STATUS} status={status} testId="listing-status" />
        <span className="text-muted">
          {channelName(channel)} · {destination.name} · {PRODUCT_TYPES[productType]}
        </span>
      </PageHead>
      <div className="space-y-4">
        <Panel title={status === 'DRAFT' ? 'Draft' : 'Products and limits'}>
          {canEdit ? (
            <ListingBuilder
              about={{ channel, destination, productType }}
              limits={limits}
              listing={listing}
              onUnsaved={setIsUnsaved}
            />
          ) : (
            <div className="space-y-4">
              <Contents listing={listing} />
            </div>
          )}
        </Panel>
        <Panel title={status === 'DRAFT' ? 'What buyers will read' : 'What buyers read'}>
          <p className="max-w-3xl whitespace-pre-line">{listing.description}</p>
        </Panel>
      </div>
    </>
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
