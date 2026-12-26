'use client';

import { ActionDialog, useActions } from '@/components/actions';
import { Button } from '@/components/button';
import { ErrorNote } from '@/components/error-note';
import { Time } from '@/components/values';
import { type CatalogueState, checkCatalogue } from '@/lib/endpoints/catalogue';
import { reportText } from '@/lib/catalogue-texts';
import { useCan } from '@/lib/permissions';
import type { ApiData } from '@/lib/use-api';

/** When the provider was last asked, and asking it now. */
export function LastCheck({ state: { data, error, reload } }: { state: ApiData<CatalogueState> }) {
  const { open } = useActions();
  const canCheck = useCan('settings.edit');
  if (!data) return error ? <ErrorNote error={error} onReload={reload} /> : null;
  const { checkedAt, failedAt, isChecking } = data;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
      <p className="text-muted">
        {isChecking ? (
          'The provider’s catalogue is being read now.'
        ) : checkedAt ? (
          <>
            Last checked with the provider: <Time value={checkedAt} />. That happens once a day.
          </>
        ) : (
          'Not checked with the provider yet. That happens once a day.'
        )}
      </p>
      {failedAt && !isChecking && (
        <p className="font-medium text-red-800">
          The check of <Time value={failedAt} /> failed. We try again every hour.
        </p>
      )}
      {canCheck && !isChecking && <Button onClick={() => open(<CheckDialog />)}>Check now</Button>}
    </div>
  );
}

function CheckDialog() {
  return (
    <ActionDialog
      title="Check the provider’s catalogue now?"
      submit="Check now"
      onSubmit={async () => reportText(await checkCatalogue())}
    >
      <p>
        We read everything that the provider sells. New costs change our default prices at once, and
        are sent to the marketplaces. This can take a minute or two.
      </p>
    </ActionDialog>
  );
}
