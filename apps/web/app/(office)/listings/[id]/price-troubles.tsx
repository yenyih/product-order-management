import { Money } from '@/components/values';
import { channelName } from '@/lib/codes';
import type { Listing } from '@/lib/endpoints/listings';
import { count } from '@/lib/format';

/** Prices that buyers at the marketplace don't see yet. */
export function PriceTroubles({ listing: { status, variations, channel, limitBreach } }: { listing: Listing }) {
  // While it is being published, its prices go with it.
  if (status !== 'LIVE') return null;
  const refused = variations.filter(({ push }) => push?.status === 'FAILED');
  const waiting = variations.filter(({ push }) => push?.status === 'PENDING').length;
  const there = channelName(channel);
  return (
    <>
      {refused.length > 0 && (
        <div className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-red-900">
          <p>{there} did not take these prices. Buyers there still see the ones of before:</p>
          <ul className="mt-1 list-disc pl-5">
            {refused.map(({ id, option1, option2, priceMyr, push }) => (
              <li key={id}>
                {option1}, {option2}: <Money value={priceMyr} currency="MYR" />
                {push!.lastAcceptedMyr && (
                  <>
                    , at {there} <Money value={push!.lastAcceptedMyr} currency="MYR" />
                  </>
                )}
                {push!.error && `. Message: ${push!.error}`}
              </li>
            ))}
          </ul>
        </div>
      )}
      {waiting > 0 && !limitBreach && (
        <p>
          {count(waiting, 'price')} {waiting === 1 ? 'is' : 'are'} on the way to {there}.
        </p>
      )}
    </>
  );
}
