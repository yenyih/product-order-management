'use client';

import {
  createContext,
  type FormEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAction } from '@/lib/use-action';
import { Button } from './button';
import { ErrorNote } from './error-note';

interface Actions {
  /** Opens a dialog. It keeps the props it is given now, however the page changes behind it. */
  open: (dialog: ReactNode) => void;
  close: () => void;
  /** Reads the page's data again. Resolves to it, or to nothing if that failed. */
  reload: () => Promise<unknown>;
  /** Says what was done. */
  say: (text: string) => void;
}

const ActionsContext = createContext<Actions | null>(null);

export function useActions(): Actions {
  const actions = useContext(ActionsContext);
  if (!actions) throw new Error('useActions is only for what is inside an ActionArea');
  return actions;
}

/** Around everything on a page that can change it: holds the open dialog, and says what was done. */
export function ActionArea({
  reload,
  children,
}: {
  reload: () => Promise<unknown>;
  children: ReactNode;
}) {
  const [dialog, setDialog] = useState<ReactNode>(null);
  const [done, setDone] = useState('');
  const close = useCallback(() => setDialog(null), []);
  const actions = useMemo(
    () => ({
      open: (next: ReactNode) => {
        setDone('');
        setDialog(next);
      },
      close,
      reload,
      say: setDone,
    }),
    [close, reload],
  );
  return (
    <ActionsContext value={actions}>
      <div role="status" className="sticky top-2 z-10">
        {done && (
          <p className="mb-4 rounded-md border border-green-300 bg-green-50 px-3 py-2 text-green-900 shadow-sm">
            {done}
          </p>
        )}
      </div>
      {children}
      {dialog}
    </ActionsContext>
  );
}

interface FormProps {
  /** On the button. Say what it does. */
  submit: string;
  /** Returns what to say once it is done. */
  onSubmit: () => Promise<string>;
  isDangerous?: boolean;
  /** Something else is more likely next. */
  isSecondary?: boolean;
  isDisabled?: boolean;
  children?: ReactNode;
  onCancel?: () => void;
  onDone?: () => void;
  /** After an error, with the page's data as it is now. For what was shown and is sent back. */
  onReloaded?: (data: unknown) => void;
}

/**
 * Inputs and the button that sends them. After success the page's data is read again before the
 * button is free. After an error everything stays as it was entered.
 */
export function ActionForm({
  submit,
  onSubmit,
  isDangerous = false,
  isSecondary = false,
  isDisabled = false,
  children,
  onCancel,
  onDone,
  onReloaded,
}: FormProps) {
  const { reload, say } = useActions();
  const { busy, error, run, forget } = useAction(async () => {
    say('');
    const done = await onSubmit();
    await reload();
    say(done);
  });
  const lookAgain = async () => {
    const data = await reload();
    forget();
    if (data !== undefined) onReloaded?.(data);
  };
  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (await run()) onDone?.();
  };
  return (
    <form method="post" onSubmit={(event) => void send(event)} className="space-y-4">
      {children && (
        <fieldset disabled={busy} className="min-w-0 space-y-4">
          {children}
        </fieldset>
      )}
      {error !== null && <ErrorNote error={error} onReload={lookAgain} />}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          look={isDangerous ? 'danger' : isSecondary ? 'secondary' : 'primary'}
          busy={busy}
          disabled={isDisabled}
        >
          {submit}
        </Button>
        {onCancel && (
          <Button onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

/** An `ActionForm` in a dialog. Open it with `useActions().open(<ActionDialog … />)`. */
export function ActionDialog({ title, ...form }: { title: string } & FormProps) {
  const { close } = useActions();
  return (
    <Dialog title={title} onClose={close}>
      <ActionForm {...form} onDone={close} onCancel={close} />
    </Dialog>
  );
}

export function Dialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current!;
    // Unlike the attribute `open`, this keeps the focus inside, and closing gives it back.
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        // Whatever it is working on may still fail, and then has to say so.
        if (!event.currentTarget.querySelector('[aria-busy="true"]')) onClose();
      }}
      className="m-auto w-[min(34rem,calc(100vw-2rem))] rounded-lg p-5 shadow-xl backdrop:bg-slate-900/40"
    >
      <h2 id={titleId} className="mb-3 text-lg font-semibold">
        {title}
      </h2>
      {children}
    </dialog>
  );
}
