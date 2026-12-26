'use client';

import { type ReactNode, useState } from 'react';
import { ActionDialog, Dialog, useActions } from '@/components/actions';
import { Button } from '@/components/button';
import { CopyButton } from '@/components/copy-button';
import { ErrorNote } from '@/components/error-note';
import { AmountField, TextField } from '@/components/field';
import { Note } from '@/components/panel';
import { Money, Time } from '@/components/values';
import { attentionTitle } from '@/lib/codes';
import {
  type Attention,
  type Order,
  type OrderAction,
  orderCalls,
  orderPath,
  type Purchase,
  recordSpareCredit,
  retryPurchase,
  type Unit,
} from '@/lib/endpoints/orders';
import { count } from '@/lib/format';
import { attentionText, hasConflict } from '@/lib/purchase-note';
import { useAction } from '@/lib/use-action';
import { useReload } from '@/lib/use-api';

// The dialogs for what staff can do with an order. Each is opened with the order as it was on the
// screen, so that what is sent, such as the ids of facts, is what someone has seen.

type DialogOf = (props: { order: Order }) => ReactNode;

/** Actions on the whole order, in the order of their buttons. */
const DIALOGS = {
  'buy-held-units': ['Buy the held eSIMs', BuyDialog],
  'close-held-units': ['Close without buying', CloseDialog],
  'resend-delivery': ['Send again', ResendDialog],
  'buyer-email': ['Correct the email', EmailDialog],
  'page-link': ['Get the buyer’s link', LinkDialog],
  'new-page-link': ['End the link', NewLinkDialog],
  'mark-sent': ['Mark as sent', MarkSentDialog],
  'retry-confirmation': ['Tell the marketplace again', ConfirmationDialog],
} satisfies Partial<Record<OrderAction, [string, DialogOf]>>;

type WholeOrderAction = keyof typeof DIALOGS;
export const ORDER_ACTIONS = Object.keys(DIALOGS) as WholeOrderAction[];

/** Buttons for those of `actions` that the API allows this person now. */
export function ActionButtons({ order, actions }: { order: Order; actions: WholeOrderAction[] }) {
  const { open } = useActions();
  return actions
    .filter((action) => order.actions.includes(action))
    .map((action) => {
      const [text, DialogFor] = DIALOGS[action];
      return (
        <Button key={action} onClick={() => open(<DialogFor order={order} />)}>
          {text}
        </Button>
      );
    });
}

export function AcknowledgeButton({ order, attention }: { order: Order; attention: Attention }) {
  const { open } = useActions();
  return (
    <Button onClick={() => open(<AcknowledgeDialog order={order} attention={attention} />)}>
      Mark as settled
    </Button>
  );
}

/** When each thing was noticed that a decision is about. The API refuses if there are others now. */
function Noticed({ attention }: { attention: Attention }) {
  return (
    <ul className="text-muted">
      {attention.facts.map(({ id, raisedAt }) => (
        <li key={id}>
          Noticed <Time value={raisedAt} />
        </li>
      ))}
    </ul>
  );
}

const factIdsOf = (shown: Attention[]) => shown.flatMap(({ facts }) => facts.map(({ id }) => id));

function AcknowledgeDialog({ order, attention }: { order: Order; attention: Attention }) {
  const { close } = useActions();
  const [{ of, shown }, setShown] = useState({ of: order, shown: attention });
  const { code } = shown;
  const { title, explanation } = attentionText(of, shown);
  const reload = useReload<Order>(orderPath(order.id));
  return (
    <ActionDialog
      title={title}
      submit="Mark as settled"
      onSubmit={async () => {
        await orderCalls(order.id).acknowledge([{ code, factIds: factIdsOf([shown]) }]);
        return `Settled: “${title}”.`;
      }}
      latest={{
        reload,
        use: (now) => {
          const still = now.attention.find((each) => each.code === code);
          if (still) setShown({ of: now, shown: still });
          else close();
        },
      }}
    >
      <p>{explanation}</p>
      <Noticed attention={shown} />
      <p>
        Do this once nothing is left to do about it. Your name is saved with it, and it comes back
        only if something new happens.
      </p>
    </ActionDialog>
  );
}

function BuyDialog({ order }: { order: Order }) {
  return (
    <ActionDialog
      title="Buy the held eSIMs?"
      submit="Buy"
      onSubmit={async () => {
        const { purchaseIds } = await orderCalls(order.id).buyHeldUnits();
        return `${count(purchaseIds.length, 'eSIM')} ordered from the provider.`;
      }}
    >
      <p>
        We buy every eSIM of this order that is on hold and not covered by a refund, and send them
        to the buyer. The provider charges us for them.
      </p>
    </ActionDialog>
  );
}

/** Why eSIMs of an order can be on hold without a purchase. */
const heldBecause = ({ attention }: Order) =>
  attention.filter(({ code }) => code === 'FIRST_SEEN_LATE' || code === 'ORDER_CHANGED');

function CloseDialog({ order }: { order: Order }) {
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(heldBecause(order));
  const reload = useReload<Order>(orderPath(order.id));
  return (
    <ActionDialog
      title="Close without buying?"
      submit="Close without buying"
      isDangerous
      onSubmit={async () => {
        const { unitIds } = await orderCalls(order.id).closeHeldUnits(reason, factIdsOf(shown));
        return `${count(unitIds.length, 'eSIM')} closed without buying.`;
      }}
      latest={{ reload, use: (now) => setShown(heldBecause(now)) }}
    >
      {shown.map((attention) => (
        <div key={attention.code}>
          <p className="font-medium">{attentionTitle(attention.code)}</p>
          <Noticed attention={attention} />
        </div>
      ))}
      <p>
        Only if the buyer already has what they paid for. The held eSIMs are cancelled for good, and
        nothing is sent.
      </p>
      <TextField
        label="Reason"
        name="reason"
        hint="For the audit log, such as “Served by hand on 24 December”."
        required
        maxLength={500}
        value={reason}
        onChange={setReason}
      />
    </ActionDialog>
  );
}

function ResendDialog({ order }: { order: Order }) {
  return (
    <ActionDialog
      title="Send the link again?"
      submit="Send again"
      onSubmit={async () => {
        await orderCalls(order.id).resendDelivery();
        return 'The link is being sent again.';
      }}
    >
      <p>
        {order.buyerEmail
          ? `The buyer gets the link to their eSIMs at ${order.buyerEmail}.`
          : 'The buyer gets the link to their eSIMs in the marketplace’s chat.'}
      </p>
    </ActionDialog>
  );
}

function EmailDialog({ order }: { order: Order }) {
  const [email, setEmail] = useState(order.buyerEmail ?? '');
  return (
    <ActionDialog
      title="Correct the buyer’s email"
      submit="Save"
      onSubmit={async () => {
        const { changed, unitsToSend, linkEnded } = await orderCalls(order.id).changeEmail(
          email.trim(),
        );
        if (!changed) return 'That is the address we had already. Nothing was changed.';
        const ended = linkEnded ? ' The link from before no longer works.' : '';
        return unitsToSend > 0
          ? `Saved.${ended} The link to ${count(unitsToSend, 'eSIM')} goes to the new address.`
          : `Saved.${ended} No eSIM is waiting to be sent, so nothing is sent now.`;
      }}
    >
      <TextField
        label="Email"
        name="email"
        type="email"
        required
        maxLength={254}
        value={email}
        onChange={setEmail}
        hint="The link that went to another address stops working. eSIMs that are ready but not delivered are sent to the new one at once. For delivered ones, send the buyer’s link yourself."
      />
    </ActionDialog>
  );
}

function MarkSentDialog({ order }: { order: Order }) {
  return (
    <ActionDialog
      title="Have you sent the link?"
      submit="Yes, mark as sent"
      onSubmit={async () => {
        const { unitIds } = await orderCalls(order.id).markSent();
        return `${count(unitIds.length, 'eSIM')} marked as delivered.`;
      }}
    >
      <p>
        First get the buyer’s link and send it to them yourself. Marking it as sent counts the eSIMs
        as delivered, and we send nothing more.
      </p>
    </ActionDialog>
  );
}

function ConfirmationDialog({ order }: { order: Order }) {
  return (
    <ActionDialog
      title="Tell the marketplace again?"
      submit="Tell it again"
      onSubmit={async () => {
        await orderCalls(order.id).retryConfirmation();
        return 'We are telling the marketplace again, for up to 24 hours.';
      }}
    >
      <p>We tell the marketplace that the buyer has everything, and keep trying for 24 hours.</p>
    </ActionDialog>
  );
}

function LinkDialog({ order }: { order: Order }) {
  return (
    <LinkShown
      title="The buyer’s link"
      submit="Show the link"
      getUrl={async () => (await orderCalls(order.id).pageLink()).url}
    />
  );
}

function NewLinkDialog({ order }: { order: Order }) {
  return (
    <LinkShown
      title="End the buyer’s link?"
      submit="End it and make a new one"
      getUrl={async () => (await orderCalls(order.id).newPageLink()).url}
    >
      <p>
        Do this if the link has reached someone else. The one from before stops working at once,
        also for the buyer, so send them the new one. eSIMs that are not sent yet go out with it by
        themselves. An eSIM that was installed already stays installed.
      </p>
    </LinkShown>
  );
}

/** The link is only in this dialog, and gone once it is closed. */
function LinkShown({
  title,
  submit,
  getUrl,
  children,
}: {
  title: string;
  submit: string;
  getUrl: () => Promise<string>;
  children?: ReactNode;
}) {
  const { close } = useActions();
  const [url, setUrl] = useState<string | null>(null);
  const { busy, error, run } = useAction(async () => setUrl(await getUrl()));
  return (
    <Dialog title={title} onClose={close}>
      <div className="space-y-3">
        {!url && children}
        <Note look="warning">
          Whoever has this link can install the eSIMs of this order. Send it to the buyer only. Each
          time someone gets it is saved in the audit log.
        </Note>
        {url && (
          <>
            <p
              data-testid="page-link"
              className="rounded-md bg-slate-100 p-2 font-mono wrap-anywhere select-all"
            >
              {url}
            </p>
            <CopyButton text={url} label="Copy the link" />
          </>
        )}
        {error !== null && <ErrorNote error={error} />}
        <div className="flex gap-2">
          {!url && (
            <Button look="primary" busy={busy} onClick={() => void run()}>
              {submit}
            </Button>
          )}
          <Button onClick={close}>Close</Button>
        </div>
      </div>
    </Dialog>
  );
}

export function RetryPurchaseDialog({ order, unit }: { order: Order; unit: Unit }) {
  return (
    <ActionDialog
      title={`Buy eSIM ${unit.number} again?`}
      submit="Buy again"
      onSubmit={async () => {
        await retryPurchase(unit.id);
        return `Another attempt for eSIM ${unit.number} is on its way to the provider.`;
      }}
    >
      {hasConflict(order) && (
        <Note look="warning">
          <strong>Ask the provider first.</strong> It has reported two different eSIMs, and one of
          them may be the one for this purchase. Buying again may pay for the same eSIM twice.
        </Note>
      )}
      <p>
        We first ask the provider whether an earlier attempt worked after all, so the same eSIM is
        not bought twice. If it did not, we buy a new one.
      </p>
    </ActionDialog>
  );
}

export function SpareCreditDialog({ purchase }: { purchase: Purchase }) {
  const [amount, setAmount] = useState(purchase.providerCreditUsd ?? '');
  return (
    <ActionDialog
      title="Provider’s credit for this eSIM"
      submit="Record credit"
      onSubmit={async () => {
        await recordSpareCredit(purchase.id, amount);
        return 'The credit is recorded.';
      }}
    >
      <p>
        No one gets this eSIM. Claim it from the provider by hand, then enter what they gave back.
        {purchase.costUsd && (
          <>
            {' '}
            It cost us <Money value={purchase.costUsd} currency="USD" />.
          </>
        )}
      </p>
      <AmountField
        label="Provider credit (USD)"
        name="amountUsd"
        hint="0 if they gave nothing back."
        required
        value={amount}
        onChange={setAmount}
      />
    </ActionDialog>
  );
}
