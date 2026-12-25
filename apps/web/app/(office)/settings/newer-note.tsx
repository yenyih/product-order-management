import type { ReactNode } from 'react';
import { Button } from '@/components/button';
import { Note } from '@/components/panel';

/** Someone else has saved these settings since. Nothing is saved over theirs before this is answered. */
export function NewerNote({
  children,
  onKeep,
  onTake,
}: {
  /** What is saved now. */
  children: ReactNode;
  onKeep: () => void;
  onTake: () => void;
}) {
  return (
    <Note look="warning">
      <div role="alert" className="space-y-2">
        {children}
        <p>What you entered is still here, and not saved.</p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={onKeep}>Go on with mine</Button>
          <Button onClick={onTake}>Take theirs</Button>
        </div>
      </div>
    </Note>
  );
}
