'use client';

import { useState } from 'react';
import { Button } from './button';

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [result, setResult] = useState<'COPIED' | 'FAILED' | null>(null);
  const copy = () =>
    // Browsers have no clipboard for pages that don't come over HTTPS.
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(
        () => setResult('COPIED'),
        () => setResult('FAILED'),
      );
  return (
    <span className="inline-flex items-center gap-2">
      <Button onClick={() => void copy()}>{label}</Button>
      <span role="status" className="text-muted">
        {result === 'COPIED' && 'Copied'}
        {result === 'FAILED' && 'Can’t copy here. Select the text instead.'}
      </span>
    </span>
  );
}
