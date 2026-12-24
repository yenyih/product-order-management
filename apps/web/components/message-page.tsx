import type { ReactNode } from 'react';

/** A page that only says something. */
export function MessagePage({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <main className="mx-auto max-w-md px-6 py-24 text-center">
      <h1 className="text-xl font-semibold">{title}</h1>
      <div className="mt-3 text-base text-muted">{children}</div>
    </main>
  );
}
