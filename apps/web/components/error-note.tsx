'use client';

import { createContext, useContext, useState } from 'react';
import { ApiError } from '@/lib/api';
import { errorText } from '@/lib/codes';
import { Button } from './button';

/** What is open on the order that the page is about, for errors that name some of it. */
export const OpenCodes = createContext<readonly string[]>([]);

/** These say themselves what to do, and reading again wouldn't help. */
const CLEAR_ERRORS = new Set([
  'LISTING_INVALID',
  'PERHAPS_CREATED',
  'PRICE_RATIO',
  'TOO_MANY_VARIATIONS',
  'BELOW_COST',
]);

/**
 * What went wrong. If the page may be out of date, it offers to read it again, which leaves
 * everything that was entered as it is.
 */
export function ErrorNote({
  error,
  onReload,
  atFields,
}: {
  error: unknown;
  /** Resolves to nothing if reading failed. */
  onReload?: () => Promise<unknown>;
  /** Names of the fields that show their own part of the error. */
  atFields?: readonly string[];
}) {
  const [busy, setBusy] = useState(false);
  const [hasFailed, setHasFailed] = useState(false);
  const { text, lines, link } = errorText(error, atFields, useContext(OpenCodes));
  const status = error instanceof ApiError ? error.status : null;
  const mayBeOld =
    status !== null &&
    !CLEAR_ERRORS.has((error as ApiError).code) &&
    (status === 0 || status === 404 || status === 409 || status >= 500);
  const reload = async () => {
    setBusy(true);
    setHasFailed(false);
    setHasFailed((await onReload!()) === undefined);
    setBusy(false);
  };
  return (
    <div role="alert" className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-red-900">
      <p>{text}</p>
      {lines.length > 0 && (
        <ul className="mt-1 list-disc pl-5">
          {lines.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      )}
      {link && (
        <p className="mt-1">
          {/* Not here, as what was entered would be lost. */}
          <a href={link.href} target="_blank" rel="noreferrer" className="underline">
            {link.text}
          </a>
        </p>
      )}
      {hasFailed && <p className="mt-1">Reloading did not work. Try again in a moment.</p>}
      {onReload && mayBeOld && (
        <div className="mt-2">
          <Button busy={busy} onClick={() => void reload()}>
            Reload
          </Button>
        </div>
      )}
    </div>
  );
}
