import { Badge } from '@/components/values';
import type { ListingRow } from '@/lib/endpoints/listings';
import { breachText, marketplaceBadges } from '@/lib/listing-texts';

/** How a listing stands at its marketplace, with what the marketplace said. */
export function ListingState({ listing }: { listing: ListingRow }) {
  const { limitBreach, channel, marketplace } = listing;
  return (
    <div className="space-y-1">
      {limitBreach && (
        <p>
          <Badge label={['Over the limit', 'bad']} />
          <span className="mt-0.5 block text-xs text-red-800">{breachText(channel)}</span>
        </p>
      )}
      {marketplaceBadges(listing).map((label) => (
        <p key={label[0]}>
          <Badge label={label} />
        </p>
      ))}
      {marketplace?.error && (
        <p className="text-xs wrap-anywhere">
          <span className="text-muted">Message: </span>
          {marketplace.error}
        </p>
      )}
    </div>
  );
}
