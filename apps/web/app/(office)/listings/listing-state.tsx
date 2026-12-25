import { Badge } from '@/components/values';
import type { ListingRow } from '@/lib/endpoints/listings';
import { breachText, marketplaceState } from '@/lib/listing-texts';

/**
 * How a listing stands at its marketplace, with what the marketplace said. `hasOldPrices`: buyers
 * there don't see all of our prices, so nothing may say that it is in sync.
 */
export function ListingState({
  listing,
  hasOldPrices = false,
}: {
  listing: ListingRow;
  hasOldPrices?: boolean;
}) {
  const state = marketplaceState(listing);
  const { limitBreach, channel, marketplace } = listing;
  const isHidden = state?.label[1] === 'good' && (limitBreach || hasOldPrices);
  return (
    <div className="space-y-1">
      {limitBreach && (
        <p>
          <Badge label={['Over the limit', 'bad']} />
          <span className="mt-0.5 block text-xs text-red-800">{breachText(channel)}</span>
        </p>
      )}
      {state && !isHidden && (
        <p>
          <Badge label={state.label} />
        </p>
      )}
      {marketplace?.error && (
        <p className="text-xs wrap-anywhere">
          <span className="text-muted">Message: </span>
          {marketplace.error}
        </p>
      )}
    </div>
  );
}
