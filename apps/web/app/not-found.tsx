import Link from 'next/link';
import { MessagePage } from '@/components/message-page';

export default function NotFound() {
  return (
    <MessagePage title="There is no such page">
      <Link href="/">Go to the start page</Link>
    </MessagePage>
  );
}
