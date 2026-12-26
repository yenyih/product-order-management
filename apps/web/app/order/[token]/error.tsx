'use client';

import { Button } from '@/components/button';
import { MessagePage } from '@/components/message-page';

export default function BuyerPageError() {
  return (
    <MessagePage title="We can’t show your eSIMs right now">
      <p className="mb-4">Your eSIMs are safe. Try again in a few minutes.</p>
      <Button onClick={() => window.location.reload()}>Try again</Button>
    </MessagePage>
  );
}
