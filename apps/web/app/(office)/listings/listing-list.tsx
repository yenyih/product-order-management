'use client';

import Link from 'next/link';
import { type Column, DataTable } from '@/components/data-table';
import { SelectField } from '@/components/field';
import { FilterBar } from '@/components/filter-bar';
import { OverLimit } from '@/components/limit-meters';
import { PageHead } from '@/components/panel';
import { Money, StatusBadge, Time } from '@/components/values';
import type { Page } from '@/lib/api';
import { CHANNELS, channelName, fieldErrors, optionsOf } from '@/lib/codes';
import { type Choices, CHOICES, type ListingRow, listingsPath } from '@/lib/endpoints/listings';
import { ratioReading, variationsReading } from '@/lib/listing-grid';
import { LISTING_STATUS, PRODUCT_TYPES } from '@/lib/listing-texts';
import { useCan } from '@/lib/permissions';
import { useApi } from '@/lib/use-api';
import { useFilters } from '@/lib/use-filters';
import { ListingState } from './listing-state';

const COLUMNS: Column<ListingRow>[] = [
  {
    head: 'Listing',
    cell: ({ id, title }) => (
      <div className="min-w-40">
        <Link href={`/listings/${id}`} className="font-medium wrap-anywhere">
          {title}
        </Link>
      </div>
    ),
  },
  {
    head: 'Status',
    // Together, so that a phone shows both: "Archived" alone would hide that it may still sell.
    cell: (listing) => (
      <div className="min-w-44 space-y-1">
        <StatusBadge labels={LISTING_STATUS} status={listing.status} />
        <ListingState listing={listing} />
      </div>
    ),
  },
  { head: 'Channel', cell: ({ channel }) => channelName(channel) },
  {
    head: 'Variations',
    cell: (listing) => {
      const { text, isOver } = variationsReading(listing);
      return <OverLimit isOver={isOver}>{text}</OverLimit>;
    },
  },
  {
    head: 'Price range',
    cell: (listing) => {
      const { lowestMyr, highestMyr } = listing;
      const { text, isOver } = ratioReading(listing);
      return (
        <>
          <OverLimit isOver={isOver}>{text}</OverLimit>
          {lowestMyr !== null && highestMyr !== null && (
            <span className="block text-xs whitespace-nowrap text-muted">
              <Money value={lowestMyr} currency="MYR" /> to{' '}
              <Money value={highestMyr} currency="MYR" />
            </span>
          )}
        </>
      );
    },
  },
  { head: 'Destination', cell: ({ destination }) => destination.name },
  { head: 'Type', cell: ({ productType }) => PRODUCT_TYPES[productType] },
  { head: 'Changed (MYT)', cell: ({ updatedAt }) => <Time value={updatedAt} bare /> },
];

/** What we last told the marketplace about the listing. Its prices have a state of their own. */
const MARKETPLACE = { FAILED: 'Has a problem', PENDING: 'Being told', SYNCED: 'Told' };
// "No" is every other listing: also drafts.
const OVER_LIMIT = { true: 'Yes', false: 'No' };

export function ListingList() {
  const { get, set, isFiltered } = useFilters();
  const canEdit = useCan('listings.edit');
  const search = get('search') ?? '';
  const choices = useApi<Choices>(CHOICES);
  const listings = useApi<Page<ListingRow>>(
    listingsPath({
      channel: get('channel'),
      destination: get('destination'),
      productType: get('productType'),
      status: get('status'),
      breach: get('breach'),
      marketplace: get('marketplace'),
      search,
      cursor: get('cursor'),
    }),
  );
  const select = (name: string, label: string, options: [string, string][], error?: string) => (
    <SelectField
      label={label}
      value={get(name) ?? ''}
      onChange={(value) => set({ [name]: value })}
      options={options}
      error={error}
    />
  );
  return (
    <>
      <PageHead title="Listings">
        {canEdit && (
          <Link
            href="/listings/new"
            className="inline-flex min-h-9 items-center rounded-md bg-accent px-3 py-1.5 font-medium text-white hover:bg-accent-strong hover:no-underline"
          >
            New listing
          </Link>
        )}
      </PageHead>
      <FilterBar
        search={{
          label: 'Part of the title',
          value: search,
          onSearch: (text) => set({ search: text }),
          error: fieldErrors(listings.error).get('search'),
        }}
      >
        {select('channel', 'Channel', optionsOf(CHANNELS, 'All'))}
        {select(
          'destination',
          'Destination',
          [['', 'All'], ...(choices.data?.destinations ?? []).map(({ id, name }): [string, string] => [id, name])],
          choices.error && 'The destinations could not be read. Reload the page',
        )}
        {select('productType', 'Type', optionsOf(PRODUCT_TYPES, 'All'))}
        {select('status', 'Status', optionsOf(LISTING_STATUS, 'All'))}
        {select('marketplace', 'At its marketplace', optionsOf(MARKETPLACE, 'All'))}
        {select('breach', 'Over a limit', optionsOf(OVER_LIMIT, 'All'))}
      </FilterBar>
      <DataTable
        title="Listings"
        columns={COLUMNS}
        page={listings}
        atFields={['search']}
        empty={isFiltered ? 'No listing fits these filters.' : 'No listings yet.'}
      />
    </>
  );
}
