'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { ActionArea } from '@/components/actions';
import { Button } from '@/components/button';
import { SelectField } from '@/components/field';
import { Loaded } from '@/components/loaded';
import { PageHead, Panel } from '@/components/panel';
import { withQuery } from '@/lib/api';
import { CHANNELS, channelName, optionsOf } from '@/lib/codes';
import { type Choices, CHOICES, type Listing, listingPath } from '@/lib/endpoints/listings';
import type { Channel } from '@/lib/endpoints/orders';
import type { ProductType } from '@/lib/endpoints/products';
import { isId } from '@/lib/ids';
import { PRODUCT_TYPES } from '@/lib/listing-texts';
import { useCan } from '@/lib/permissions';
import { useApi } from '@/lib/use-api';
import { ListingBuilder } from '../listing-builder';

/** What it is for comes from the address: by itself, or from another listing. */
export function NewListing() {
  const canEdit = useCan('listings.edit');
  const address = useSearchParams();
  const from = address.get('from');
  return (
    <>
      <p className="mb-2">
        <Link href="/listings">All listings</Link>
      </p>
      {!canEdit ? (
        <>
          <PageHead title="New listing" />
          <p>Only Operations and admins make listings.</p>
        </>
      ) : from && isId(from) ? (
        <Copy key={from} id={from} />
      ) : (
        <Empty key={address.toString()} address={address} />
      )}
    </>
  );
}

function Copy({ id }: { id: string }) {
  // Kept as it was first read, as a draft is made from it meanwhile.
  const request = useApi<Listing>(listingPath(id));
  return (
    <ActionArea reload={request.reload}>
      <Loaded request={request}>
        {(listing) => <Builder about={listing} limits={listing.limits} copyOf={listing} />}
      </Loaded>
    </ActionArea>
  );
}

function Empty({ address }: { address: URLSearchParams }) {
  const request = useApi<Choices>(CHOICES);
  return (
    <ActionArea reload={request.reload}>
      <Loaded request={request}>
        {(choices) => {
          const channel = address.get('channel') ?? '';
          const productType = address.get('type') ?? '';
          const destination = choices.destinations.find(
            (each) => each.id === address.get('destination'),
          );
          const isKnown = Object.hasOwn(CHANNELS, channel) && Object.hasOwn(PRODUCT_TYPES, productType);
          if (!destination || !isKnown) return <Choose choices={choices} />;
          return (
            <Builder
              about={{
                channel: channel as Channel,
                destination,
                productType: productType as ProductType,
              }}
              limits={choices.limits[channel as Channel]}
            />
          );
        }}
      </Loaded>
    </ActionArea>
  );
}

function Builder(props: Pick<Parameters<typeof ListingBuilder>[0], 'about' | 'limits' | 'copyOf'>) {
  const { channel, destination, productType } = props.about;
  return (
    <>
      <PageHead title="New listing">
        <span className="text-muted">
          {channelName(channel)} · {destination.name} · {PRODUCT_TYPES[productType]}
        </span>
        <Link href="/listings/new">Choose another kind</Link>
      </PageHead>
      <Panel title="Draft">
        <ListingBuilder {...props} />
      </Panel>
    </>
  );
}

/** They can't change later: a product's price and place are those of one channel. */
function Choose({ choices }: { choices: Choices }) {
  const router = useRouter();
  const [channel, setChannel] = useState('');
  const [destination, setDestination] = useState('');
  const [type, setType] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    router.push(withQuery('/listings/new', { channel, destination, type }));
  };
  const places = choices.destinations.map(({ id, name }): [string, string] => [id, name]);
  return (
    <>
      <PageHead title="New listing" />
      <form method="post" onSubmit={submit} className="max-w-sm space-y-4">
        <p className="text-muted">What is it for? This can’t be changed later.</p>
        <SelectField
          label="Channel"
          required
          value={channel}
          onChange={setChannel}
          options={optionsOf(CHANNELS, 'Choose one')}
        />
        <SelectField
          label="Destination"
          required
          value={destination}
          onChange={setDestination}
          options={[['', 'Choose one'], ...places]}
        />
        <SelectField
          label="Type"
          required
          value={type}
          onChange={setType}
          options={optionsOf(PRODUCT_TYPES, 'Choose one')}
        />
        <Button type="submit" look="primary">
          Continue
        </Button>
      </form>
    </>
  );
}
