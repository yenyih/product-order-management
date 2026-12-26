'use client';

import { type FormEvent, useState } from 'react';
import { ActionDialog } from '@/components/actions';
import { Button } from '@/components/button';
import { Loading } from '@/components/data-table';
import { ErrorNote } from '@/components/error-note';
import { TextField } from '@/components/field';
import { Money } from '@/components/values';
import type { Page } from '@/lib/api';
import { type Item, type Order, orderCalls } from '@/lib/endpoints/orders';
import { type Product, productsPath } from '@/lib/endpoints/products';
import { count } from '@/lib/format';
import { useApi } from '@/lib/use-api';

/** Says which product an item with an unknown SKU stands for. Buying follows from that. */
export function IdentifyDialog({ order, item }: { order: Order; item: Item }) {
  const [search, setSearch] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Product | null>(null);
  const wanted = item.quantity - item.cancelledQuantity;
  return (
    <ActionDialog
      title="Which product is this?"
      submit={chosen ? `Use ${chosen.name}` : 'Choose a product'}
      isDisabled={!chosen}
      onSubmit={async () => {
        const { purchaseIds } = await orderCalls(order.id).identify(item.id, chosen!.id);
        return purchaseIds.length > 0
          ? `Saved. ${count(purchaseIds.length, 'eSIM')} ordered from the provider.`
          : 'Saved. Nothing is bought yet: the order still waits for something else.';
      }}
    >
      <p>
        The buyer ordered <strong>{item.title || 'an item without a title'}</strong> (SKU {item.sku}
        ), {count(wanted, 'eSIM')} for <Money value={item.unitPriceMyr} currency="MYR" />{' '}
        each. Once you choose, we buy {wanted === 1 ? 'it' : 'them'} from the provider, so
        check the country, the data and the days.
      </p>
      <Search
        onSearch={(text) => {
          setSearch(text);
          setChosen(null);
        }}
      />
      {search && <Results search={search} chosen={chosen} onChoose={setChosen} />}
    </ActionDialog>
  );
}

/** Not a form of its own, as it is inside one: Enter has to search here, and not to save. */
function Search({ onSearch }: { onSearch: (text: string) => void }) {
  const [text, setText] = useState('');
  const search = (event: FormEvent) => {
    event.preventDefault();
    if (text.trim()) onSearch(text.trim());
  };
  return (
    <div className="flex items-end gap-2">
      <div className="flex-1">
        <TextField
          label="Find a product"
          type="search"
          maxLength={100}
          placeholder="China 3GB, or a product code"
          value={text}
          onChange={setText}
          onKeyDown={(event) => event.key === 'Enter' && search(event)}
        />
      </div>
      <Button onClick={search}>Search</Button>
    </div>
  );
}

function Results({
  search,
  chosen,
  onChoose,
}: {
  search: string;
  chosen: Product | null;
  onChoose: (product: Product) => void;
}) {
  const { data, error, reload } = useApi<Page<Product>>(
    productsPath({ search, onSale: 'true', limit: '20' }),
  );
  if (error) return <ErrorNote error={error} onReload={reload} />;
  if (!data) return <Loading />;
  if (data.items.length === 0) {
    return <p role="status">No product on sale has “{search}” in its name or code.</p>;
  }
  return (
    <fieldset>
      <legend className="mb-1 font-medium">
        {data.nextCursor
          ? 'The first 20 products. Search for more words to see fewer.'
          : 'Products'}
      </legend>
      <div className="max-h-64 divide-y divide-line overflow-y-auto rounded-md border border-line">
        {data.items.map((product) => (
          <label key={product.id} className="flex cursor-pointer gap-2 px-3 py-2 hover:bg-slate-50">
            <input
              type="radio"
              name="product"
              checked={chosen?.id === product.id}
              onChange={() => onChoose(product)}
            />
            <span className="min-w-0 wrap-anywhere">
              {product.name}
              <span className="block text-xs text-muted">
                {product.productCode}
                {product.costUsd && (
                  <>
                    {' · costs '}
                    <Money value={product.costUsd} currency="USD" />
                  </>
                )}
              </span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
