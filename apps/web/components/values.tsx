import { type Label, labelOf, type Tone } from '@/lib/codes';
import { formatMoney, formatTime } from '@/lib/format';

/** An amount as the API sent it. It is text, and stays text. */
export function Money({ value, currency }: { value: string; currency: 'MYR' | 'USD' }) {
  return <span className="whitespace-nowrap tabular-nums">{formatMoney(value, currency)}</span>;
}

/** Malaysian time. `bare` is for tables, whose heading has to say "(MYT)". */
export function Time({ value, bare = false }: { value: string; bare?: boolean }) {
  return (
    <time
      dateTime={value}
      title="Malaysian time (UTC+8)"
      className={`tabular-nums ${bare ? 'whitespace-nowrap' : ''}`}
    >
      {formatTime(value)}
      {!bare && ' MYT'}
    </time>
  );
}

const TONES: Record<Tone, string> = {
  neutral: 'bg-slate-100 text-slate-700 ring-slate-300',
  busy: 'bg-blue-50 text-blue-800 ring-blue-200',
  good: 'bg-green-50 text-green-800 ring-green-200',
  warning: 'bg-amber-50 text-amber-900 ring-amber-300',
  bad: 'bg-red-50 text-red-800 ring-red-200',
};

export function Badge({ label: [text, tone], testId }: { label: Label; testId?: string }) {
  return (
    <span
      data-testid={testId}
      className={`inline-block whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-medium ring-1 ring-inset ${TONES[tone]}`}
    >
      {text}
    </span>
  );
}

/** A status in words. `labels` is its list in lib/codes.ts. */
export function StatusBadge({
  labels,
  status,
  testId,
}: {
  labels: Record<string, Label>;
  status: string;
  testId?: string;
}) {
  return <Badge label={labelOf(labels, status)} testId={testId} />;
}
