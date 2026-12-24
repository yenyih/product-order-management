import { MessagePage } from '@/components/message-page';

/** Says the same for every link that opens nothing, and nothing about why. */
export default function UnknownLink() {
  return (
    <MessagePage title="This link does not open anything">
      Check that you copied all of it from the email or message. If it still does not work, contact
      the shop where you bought your eSIM.
    </MessagePage>
  );
}
