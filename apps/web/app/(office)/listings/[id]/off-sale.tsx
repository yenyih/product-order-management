import { channelName } from '@/lib/codes';
import type { Listing } from '@/lib/endpoints/listings';

/** What the marketplace still sells and the provider does not, and what can be done about it. */
export function OffSaleProducts({
  listing: { channel, status, variations },
  canEdit,
}: {
  listing: Listing;
  canEdit: boolean;
}) {
  // Our own website leaves such products out by itself.
  if (channel === 'WEBSITE' || (status !== 'LIVE' && status !== 'PUBLISHING')) return null;
  const gone = variations.filter(({ product }) => !product.onSale);
  const there = channelName(channel);
  if (gone.length === 0) return null;
  return (
    <section
      aria-labelledby="off-sale"
      className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-red-900"
    >
      <h3 id="off-sale" className="font-semibold">
        No longer sold by the provider
      </h3>
      <p>
        {there} still offers these products, and we can’t buy them any more. Each order for one
        fails:
      </p>
      <ul className="mt-1 list-disc pl-5">
        {gone.map(({ id, option1, option2, product }) => (
          <li key={id} className="wrap-anywhere">
            {option1}, {option2} ({product.productCode})
          </li>
        ))}
      </ul>
      <p className="mt-2 max-w-3xl">
        {canEdit
          ? 'Archive this listing, which takes it off sale there, and publish a new one without ' +
            `them. Until then, set their stock to 0 in ${there}’s Seller Centre.`
          : 'Operations or an admin settles this.'}
      </p>
    </section>
  );
}
