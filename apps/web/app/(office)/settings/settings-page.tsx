'use client';

import { useCallback, useState } from 'react';
import { ActionArea } from '@/components/actions';
import { Loaded } from '@/components/loaded';
import { Note, PageHead } from '@/components/panel';
import { UnsavedChanges } from '@/components/unsaved-changes';
import { type Settings, SETTINGS } from '@/lib/endpoints/settings';
import { useCan } from '@/lib/permissions';
import { useApi } from '@/lib/use-api';
import { ChannelForm } from './channel-form';
import { PricingForm } from './pricing-form';

export function SettingsPage() {
  if (!useCan('settings.edit')) {
    return (
      <>
        <PageHead title="Settings" />
        <Note>Only admins see and change the settings.</Note>
      </>
    );
  }
  return <AllSettings />;
}

function AllSettings() {
  const settings = useApi<Settings>(SETTINGS);
  // The forms with something in them that isn't saved.
  const [unsaved, setUnsaved] = useState<readonly string[]>([]);
  const onUnsaved = useCallback(
    (form: string, isUnsaved: boolean) =>
      setUnsaved((forms) => [...forms.filter((each) => each !== form), ...(isUnsaved ? [form] : [])]),
    [],
  );
  return (
    <ActionArea reload={settings.reload}>
      <PageHead title="Settings" />
      <UnsavedChanges has={unsaved.length > 0} />
      <Loaded request={settings}>
        {({ pricing, channels }) => (
          <div className="space-y-4">
            <PricingForm stored={pricing} channels={channels} onUnsaved={onUnsaved} />
            <div className="grid gap-4 xl:grid-cols-3">
              {channels.map((channel) => (
                <ChannelForm key={channel.channel} stored={channel} onUnsaved={onUnsaved} />
              ))}
            </div>
          </div>
        )}
      </Loaded>
    </ActionArea>
  );
}
