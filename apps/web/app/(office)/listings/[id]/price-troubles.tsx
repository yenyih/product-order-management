import Link from 'next/link';
import { Money } from '@/components/values';
import { channelName } from '@/lib/codes';
import type { Listing } from '@/lib/endpoints/listings';
import { refusedPricesOf } from '@/lib/endpoints/prices';

/** The prices that the marketplace refused, and what can be done about them. */
export function PriceTroubles({
  listing: { status, variations, channel, destination },
  canEdit,
}: {
  listing: Listing;
  canEdit: boolean;
}) {
  // While it is being published, its prices go with it.
  if (status !== 'LIVE') return null;
  const refused = variations.filter(({ push }) => push?.status === 'FAILED');
  const there = channelName(channel);
  if (refused.length === 0) return null;
  return (
    <div className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-red-900">
      <p>{there} did not take these prices. Buyers there may still see the ones of before:</p>
      <ul className="mt-1 list-disc pl-5">
        {refused.map(({ id, option1, option2, priceMyr, push }) => (
          <li key={id}>
            {option1}, {option2}: <Money value={priceMyr} currency="MYR" />
            {push!.lastAcceptedMyr && (
              <>
                , and the last one it took is{' '}
                <Money value={push!.lastAcceptedMyr} currency="MYR" />
              </>
            )}
            {push!.error && `. Message: ${push!.error}`}
          </li>
        ))}
      </ul>
      <p className="mt-2 max-w-3xl">
        {canEdit
          ? 'They are not sent again by themselves. Settle what the message names, then press ' +
            '“Send again” in Prices, or change the price there.'
          : 'They are not sent again by themselves. Operations or an admin settles this.'}{' '}
        <Link href={refusedPricesOf(channel, destination.id)} className="font-medium">
          Open these prices
        </Link>
      </p>
    </div>
  );
}
