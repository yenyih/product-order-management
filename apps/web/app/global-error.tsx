'use client';

import { MessagePage } from '@/components/message-page';
import './globals.css';

export default function GlobalError() {
  return (
    <html lang="en">
      <body>
        <MessagePage title="Something went wrong">Reload the page to try again.</MessagePage>
      </body>
    </html>
  );
}
