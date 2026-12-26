import type { ReactNode } from 'react';

/** A titled box on a page. */
export function Panel({
  title,
  aside,
  id,
  children,
}: {
  title: string;
  /** Beside the title, such as a badge. */
  aside?: ReactNode;
  id?: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-4 rounded-lg border border-line bg-white p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** The top of a page: what it is about, and what is next to it. */
export function PageHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
      <h1 className="text-xl font-semibold wrap-anywhere">{title}</h1>
      {children}
    </header>
  );
}

/** Names and values. Those without a value are left out. */
export function Facts({ facts }: { facts: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
      {facts
        .filter(
          ([, value]) => value !== null && value !== undefined && value !== false && value !== '',
        )
        .map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="text-muted">{name}</dt>
            <dd className="min-w-0 wrap-anywhere">{value}</dd>
          </div>
        ))}
    </dl>
  );
}

const NOTES = {
  info: 'border-blue-200 bg-blue-50',
  warning: 'border-amber-300 bg-amber-50',
};

export function Note({
  look = 'info',
  children,
}: {
  look?: keyof typeof NOTES;
  children: ReactNode;
}) {
  return <div className={`rounded-md border px-3 py-2 ${NOTES[look]}`}>{children}</div>;
}
