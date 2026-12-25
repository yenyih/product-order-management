'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSWRConfig } from 'swr';
import { ActionArea } from '@/components/actions';
import { type Column, DataTable } from '@/components/data-table';
import { SelectField } from '@/components/field';
import { FilterBar } from '@/components/filter-bar';
import { LookAgain } from '@/components/look-again';
import { PageHead } from '@/components/panel';
import { Tabs } from '@/components/tabs';
import { UnsavedChanges } from '@/components/unsaved-changes';
import { Money } from '@/components/values';
import type { Page } from '@/lib/api';
import { CHANNELS, fieldErrors, optionsOf } from '@/lib/codes';
import { type Choices, CHOICES } from '@/lib/endpoints/listings';
import type { Channel } from '@/lib/endpoints/orders';
import { isPricesPath, type PriceRow, pricesPath, readPrices } from '@/lib/endpoints/prices';
import { useCan } from '@/lib/permissions';
import * as prices from '@/lib/price-edits';
import { PUSH_STATUS } from '@/lib/price-texts';
import { useApi } from '@/lib/use-api';
import { useFilters } from '@/lib/use-filters';
import { ListingCell, Override, PriceCell, ProductCell } from './price-cells';
import { SaveBar, type Saving } from './save-bar';

const ALL_CHANNELS = Object.keys(CHANNELS) as Channel[];
const NOTHING: Record<Channel, prices.Edits> = { WEBSITE: {}, SHOPEE: {}, LAZADA: {} };
const YES_NO = { true: 'Yes', false: 'No' };

/** Nothing is sent for a listing over a limit, so nothing is waited for. */
const isMoving = ({ push, listing }: PriceRow) =>
  push?.status === 'PENDING' && !listing?.limitBreach;

export function PriceList() {
  const { get, set, isFiltered } = useFilters();
  const canEdit = useCan('prices.edit');
  const seesCosts = useCan('profit.view');
  const channel = ALL_CHANNELS.find((each) => each === get('view')) ?? 'WEBSITE';
  const search = get('search') ?? '';
  const choices = useApi<Choices>(CHOICES);
  const path = pricesPath({
    channel,
    destination: get('destination'),
    pushStatus: get('pushStatus'),
    overridden: get('overridden'),
    belowCost: get('belowCost'),
    breach: get('breach'),
    search,
    cursor: get('cursor'),
  });
  const page = useApi<Page<PriceRow>>(path, undefined, readPrices);
  const reload = useReloadPrices(path, page.reload);
  // Kept here for every channel, so that neither a page, a filter nor a tab drops any.
  const [allEdits, setAllEdits] = useState(NOTHING);
  const [saving, setSaving] = useState<Partial<Record<Channel, Saving>>>({});
  const edits = allEdits[channel];
  // From what is there by then: another channel may have changed meanwhile.
  const change = (of: Channel, update: prices.Update) =>
    setAllEdits((all) => ({ ...all, [of]: update(all[of]) }));
  const [seen, setSeen] = useState<Page<PriceRow>>();
  if (page.data !== seen) {
    setSeen(page.data);
    const rows = page.data?.items;
    if (rows) change(channel, (now) => prices.withRead(now, rows));
  }

  const columns: Column<PriceRow>[] = [
    { head: 'Product', cell: (row) => <ProductCell row={row} /> },
    {
      head: 'Override (MYR)',
      cell: (row) =>
        canEdit ? (
          <Override
            row={prices.rowOf(edits, row)}
            edit={edits[row.productId]}
            // What is being sent must not change under it.
            isFrozen={saving[channel] === 'sending'}
            onChange={(update) => change(channel, update)}
          />
        ) : (
          row.overrideMyr && <Money value={row.overrideMyr} currency="MYR" />
        ),
    },
    {
      head: 'Price',
      cell: (row) => <PriceCell row={prices.rowOf(edits, row)} edit={edits[row.productId]} channel={channel} />,
    },
    {
      head: 'Default',
      isNumber: true,
      cell: ({ defaultMyr }) => <Money value={defaultMyr} currency="MYR" />,
    },
    ...(seesCosts ? COSTS : []),
    { head: 'Listing', cell: (row) => <ListingCell row={row} channel={channel} /> },
  ];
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
    <ActionArea reload={reload}>
      <PageHead title="Prices">
        <Tabs
          label="Channel"
          tabs={ALL_CHANNELS.map((each) => ({
            view: each === 'WEBSITE' ? undefined : each,
            text: CHANNELS[each],
            // The website has no state of its own.
            drops: each === 'WEBSITE' ? ['pushStatus'] : [],
          }))}
        />
      </PageHead>
      <FilterBar
        search={{
          label: 'Part of the code or name',
          value: search,
          onSearch: (text) => set({ search: text }),
          error: fieldErrors(page.error).get('search'),
        }}
      >
        {select(
          'destination',
          'Destination',
          [
            ['', 'All'],
            ...(choices.data?.destinations ?? []).map(({ id, name }): [string, string] => [id, name]),
          ],
          choices.error && 'The destinations could not be read. Reload the page',
        )}
        {channel !== 'WEBSITE' &&
          select('pushStatus', `At ${CHANNELS[channel]}`, optionsOf(PUSH_STATUS, 'All'))}
        {select('overridden', 'Has an override', optionsOf(YES_NO, 'All'))}
        {select('belowCost', 'Below cost', optionsOf(YES_NO, 'All'))}
        {select('breach', 'Listing over a limit', optionsOf(YES_NO, 'All'))}
      </FilterBar>
      <DataTable
        title={`Prices on ${CHANNELS[channel]}`}
        columns={columns}
        page={page}
        atFields={['search']}
        empty={isFiltered ? 'No price fits these filters.' : 'There are no products yet.'}
      />
      <LookAgain isWaiting={page.data?.items.some(isMoving) ?? false} />
      {canEdit && (
        <>
          <UnsavedChanges
            has={ALL_CHANNELS.some((each) => prices.isPending(allEdits[each]))}
            // The edits are kept above the page, the filters and the channel.
            staysWithQuery
          />
          {/* One for each channel, as each saves by itself, also while another one is shown. */}
          {ALL_CHANNELS.map((own) => (
            <SaveBar
              key={own}
              channel={own}
              isShown={own === channel}
              edits={allEdits[own]}
              onChange={(update) => change(own, update)}
              onSaving={(state) => setSaving((all) => ({ ...all, [own]: state }))}
              others={ALL_CHANNELS.filter((each) => each !== own).flatMap((each) => {
                const { length } = prices.pendingOf(allEdits[each]);
                return length > 0 ? [{ channel: each, changes: length, saving: saving[each] }] : [];
              })}
            />
          ))}
        </>
      )}
    </ActionArea>
  );
}

/**
 * Reads the list again that is shown by then, which can be another one than when a save began. All
 * others that were read before are forgotten, as they may have prices from before it.
 */
function useReloadPrices<T>(path: string, reload: () => Promise<T>): () => Promise<T> {
  const { mutate } = useSWRConfig();
  const shown = useRef({ path, reload });
  useEffect(() => {
    shown.current = { path, reload };
  }, [path, reload]);
  return useCallback(async () => {
    const now = shown.current;
    await mutate((key) => isPricesPath(key) && key !== now.path, undefined, { revalidate: true });
    return shown.current.reload();
  }, [mutate]);
}

/** Only if the API sends them. */
const COSTS: Column<PriceRow>[] = [
  {
    head: 'Cost',
    isNumber: true,
    cell: ({ costUsd }) => costUsd && <Money value={costUsd} currency="USD" />,
  },
  {
    head: 'Margin',
    isNumber: true,
    cell: ({ marginMyr, marginPct }) =>
      marginMyr && (
        <span title="Before the channel’s fee">
          <Money value={marginMyr} currency="MYR" />
          {marginPct && (
            <span className="block text-xs whitespace-nowrap text-muted">{marginPct}%</span>
          )}
        </span>
      ),
  },
];
