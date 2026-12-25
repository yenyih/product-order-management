import { type Reading, ratioReading, tiersReading, variationsReading } from '@/lib/listing-grid';
import type { Figures } from '@/lib/endpoints/listings';
import { Money } from './values';

/** How much of its channel's limits a listing uses. */
export function LimitMeters({
  figures,
  cheapest,
  dearest,
}: {
  figures: Figures;
  /** What the lowest and the highest price are for. */
  cheapest?: string;
  dearest?: string;
}) {
  const { lowestMyr, highestMyr } = figures;
  return (
    <div className="grid gap-3 sm:grid-cols-[1fr_2fr_1fr]">
      <Meter name="Variations" reading={variationsReading(figures)} />
      <Meter name="Price range" reading={ratioReading(figures)}>
        {lowestMyr !== null && highestMyr !== null && (
          <p className="text-xs text-muted">
            Cheapest: {cheapest && `${cheapest}, `}
            <Money value={lowestMyr} currency="MYR" />. Dearest: {dearest && `${dearest}, `}
            <Money value={highestMyr} currency="MYR" />.
          </p>
        )}
      </Meter>
      <Meter name="Tiers" reading={tiersReading(figures)} />
    </div>
  );
}

function Meter({
  name,
  reading: { text, percent, isOver },
  children,
}: {
  name: string;
  reading: Reading;
  children?: React.ReactNode;
}) {
  return (
    <div role="group" aria-label={name} className="space-y-1">
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-muted">{name}</span>
        <OverLimit isOver={isOver}>{text}</OverLimit>
      </p>
      {percent !== null && (
        // An image, as the content security policy allows no inline styles.
        <svg aria-hidden="true" className="h-1.5 w-full rounded-full bg-slate-200">
          <rect
            width={`${percent}%`}
            height="100%"
            className={isOver ? 'fill-red-700' : 'fill-accent'}
          />
        </svg>
      )}
      {children}
    </div>
  );
}

/** A figure that says, not only in red, when it is more than its channel allows. */
export function OverLimit({ isOver, children }: { isOver: boolean; children: string }) {
  return (
    <span
      className={`font-medium whitespace-nowrap tabular-nums ${isOver ? 'text-red-800' : ''}`}
    >
      {children}
      {isOver && ' – too much'}
    </span>
  );
}
