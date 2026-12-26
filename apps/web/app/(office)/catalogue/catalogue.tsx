'use client';

import Link from 'next/link';
import { ActionArea } from '@/components/actions';
import { type Column, DataTable } from '@/components/data-table';
import { SelectField } from '@/components/field';
import { FilterBar } from '@/components/filter-bar';
import { PageHead } from '@/components/panel';
import { Tabs } from '@/components/tabs';
import { Badge, Money, Time } from '@/components/values';
import type { Page } from '@/lib/api';
import { channelName, CHANNELS, fieldErrors, optionsOf } from '@/lib/codes';
import {
  CATALOGUE,
  type CatalogueState,
  type CostChange,
  costChangesPath,
} from '@/lib/endpoints/catalogue';
import { type Choices, CHOICES } from '@/lib/endpoints/listings';
import { type ProductRow, productsPath } from '@/lib/endpoints/products';
import { PRODUCT_TYPES } from '@/lib/listing-texts';
import { useCan } from '@/lib/permissions';
import { type ApiData, useApi } from '@/lib/use-api';
import { useFilters } from '@/lib/use-filters';
import { LastCheck } from './last-check';

/** What the provider sells, and for those who may see costs how these have changed. */
export function Catalogue() {
  const { get } = useFilters();
  const seesCosts = useCan('profit.view');
  const showsChanges = seesCosts && get('view') === 'costs';
  const state = useApi<CatalogueState>(CATALOGUE, ({ isChecking }) => isChecking);
  const list = useApi<Page<ProductRow | CostChange>>(
    showsChanges
      ? costChangesPath({ cursor: get('cursor') })
      : productsPath({
          channel: get('channel'),
          unlisted: get('channel') && get('unlisted'),
          destination: get('destination'),
          productType: get('productType'),
          onSale: get('onSale'),
          search: get('search'),
          cursor: get('cursor'),
        }),
  );
  const reload = async () => {
    await state.reload();
    return list.reload();
  };
  return (
    <ActionArea reload={reload}>
      <PageHead title="Catalogue">
        {seesCosts && (
          <Tabs
            label="What to show"
            tabs={[
              { view: undefined, text: 'Products' },
              { view: 'costs', text: 'Cost changes' },
            ]}
          />
        )}
      </PageHead>
      <LastCheck state={state} />
      {showsChanges ? (
        <DataTable
          title="Cost changes"
          columns={CHANGES}
          page={list as ApiData<Page<CostChange>>}
          empty="No cost has changed since the first check."
        />
      ) : (
        <Products products={list as ApiData<Page<ProductRow>>} seesCosts={seesCosts} />
      )}
    </ActionArea>
  );
}

const CHANGES: Column<CostChange>[] = [
  {
    head: 'Product',
    cell: ({ product }) => <ProductName {...product} />,
  },
  { head: 'Found (MYT)', cell: ({ detectedAt }) => <Time value={detectedAt} bare /> },
  {
    head: 'Before',
    cell: ({ oldUsd }) => <Money value={oldUsd} currency="USD" />,
    isNumber: true,
  },
  { head: 'Now', cell: ({ newUsd }) => <Money value={newUsd} currency="USD" />, isNumber: true },
  {
    head: 'Prices',
    cell: ({ product }) => (
      <Link href={`/prices?search=${encodeURIComponent(product.productCode)}`}>See its price</Link>
    ),
  },
];

const PRODUCT: Column<ProductRow>[] = [
  { head: 'Product', cell: (product) => <ProductName {...product} /> },
  { head: 'Destination', cell: ({ destination }) => destination.name },
  { head: 'Type', cell: ({ type }) => PRODUCT_TYPES[type] },
  { head: 'Data', cell: ({ option1 }) => option1 },
  { head: 'Days', cell: ({ usageDays }) => usageDays, isNumber: true },
  {
    head: 'At the provider',
    cell: ({ onSale }) => (
      <Badge label={onSale ? ['On sale', 'good'] : ['Off sale', 'neutral']} />
    ),
  },
];
/** Only if the API sends it. */
const COST: Column<ProductRow> = {
  head: 'Cost',
  cell: ({ costUsd }) => costUsd && <Money value={costUsd} currency="USD" />,
  isNumber: true,
};

const ON_SALE = { true: 'On sale', false: 'Off sale' };
const LISTED = { false: 'Yes', true: 'No' };

function Products({
  products,
  seesCosts,
}: {
  products: ApiData<Page<ProductRow>>;
  seesCosts: boolean;
}) {
  const { get, set, isFiltered } = useFilters();
  const channel = get('channel');
  const choices = useApi<Choices>(CHOICES);
  const select = (name: string, label: string, options: [string, string][], error?: string) => (
    <SelectField
      label={label}
      value={get(name) ?? ''}
      onChange={(value) => set({ [name]: value })}
      options={options}
      error={error}
    />
  );
  const columns: Column<ProductRow>[] = [
    ...PRODUCT,
    ...(seesCosts ? [COST] : []),
    ...(channel
      ? [
          {
            head: `Price on ${channelName(channel)}`,
            cell: ({ priceMyr }: ProductRow) =>
              priceMyr && <Money value={priceMyr} currency="MYR" />,
            isNumber: true,
          },
          {
            head: `Listing on ${channelName(channel)}`,
            cell: ({ listing }: ProductRow) =>
              listing ? (
                <Link href={`/listings/${listing.id}`}>{listing.title}</Link>
              ) : (
                <span className="text-muted">Not listed</span>
              ),
          },
        ]
      : []),
  ];
  return (
    <>
      <FilterBar
        search={{
          label: 'Part of the code or name',
          value: get('search') ?? '',
          onSearch: (text) => set({ search: text }),
          error: fieldErrors(products.error).get('search'),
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
        {select('productType', 'Type', optionsOf(PRODUCT_TYPES, 'All'))}
        {select('onSale', 'At the provider', optionsOf(ON_SALE, 'All'))}
        <SelectField
          label="Channel"
          value={channel ?? ''}
          onChange={(value) => set({ channel: value, ...(!value && { unlisted: undefined }) })}
          options={optionsOf(CHANNELS, 'Any')}
        />
        {channel && select('unlisted', `Listed on ${channelName(channel)}`, optionsOf(LISTED, 'All'))}
      </FilterBar>
      <DataTable
        title="Products of the provider"
        columns={columns}
        page={products}
        atFields={['search']}
        empty={isFiltered ? 'No product fits these filters.' : 'There are no products yet.'}
      />
    </>
  );
}

const ProductName = ({ name, productCode }: { name: string; productCode: string }) => (
  <div className="min-w-44">
    <p className="font-medium">{name}</p>
    <p className="text-xs text-muted wrap-anywhere">{productCode}</p>
  </div>
);
