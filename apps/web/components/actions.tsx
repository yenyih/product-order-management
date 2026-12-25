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
import { fieldErrors } from '@/lib/codes';
import { useAction } from '@/lib/use-action';
import { Button } from './button';
import { ErrorNote } from './error-note';
import { FieldErrors } from './field';

interface Actions {
  /** Opens a dialog. It keeps the props it is given now, however the page changes behind it. */
  open: (dialog: ReactNode) => void;
  close: () => void;
  /** Reads the page's data again. Resolves to it, or to nothing if that failed. */
  reload: () => Promise<unknown>;
  /** Says what was done, after what was said since the last ''. */
  say: (text: string) => void;
  /** Gives what says it the focus, unless something on the page has it. */
  keepFocus: () => void;
  /** Whether a dialog is open. */
  isDeciding: () => boolean;
}

const ActionsContext = createContext<Actions | null>(null);

export function useActions(): Actions {
  const actions = useContext(ActionsContext);
  if (!actions) throw new Error('useActions is only for what is inside an ActionArea');
  return actions;
}

/** What the page before wanted to say. */
let forNextPage = '';

/** For an action that ends on another page: its ActionArea says `text`, and has the focus. */
export function sayOnNextPage(text: string): void {
  forNextPage = text;
}

/**
 * Around everything on a page that can change it: holds the open dialog, and says what was done.
 * When a dialog is closed the focus goes back to what had it when it was opened, or to what says
 * what was done if that is gone by then, or if nothing had it: Safari does not focus a button that
 * is clicked, and leaves the focus on the page's body.
 */
export function ActionArea({
  reload,
  children,
}: {
  reload: () => Promise<unknown>;
  children: ReactNode;
}) {
  const [dialog, setDialog] = useState<ReactNode>(null);
  // More than one if forms were at work at the same time: each clears this as it begins.
  const [done, setDone] = useState(() => (forNextPage ? [forNextPage] : []));
  const opener = useRef<Element | null>(null);
  const status = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!forNextPage) return;
    forNextPage = '';
    status.current!.focus();
  }, []);
  // Once the dialog is off the page, as it can't be given the focus from behind it.
  useEffect(() => {
    const from = opener.current;
    if (dialog !== null || from === null) return;
    opener.current = null;
    if (from instanceof HTMLElement && from.isConnected && from !== document.body) from.focus();
    else status.current!.focus();
  }, [dialog]);
  // Kept beside the state, to be asked between renders.
  const deciding = useRef(false);
  const keepFocus = useCallback(() => {
    if (document.activeElement === document.body) status.current?.focus();
  }, []);
  const isDeciding = useCallback(() => deciding.current, []);
  const close = useCallback(() => {
    deciding.current = false;
    setDialog(null);
  }, []);
  const actions = useMemo(
    () => ({
      open: (next: ReactNode) => {
        opener.current = document.activeElement;
        deciding.current = true;
        setDone([]);
        setDialog(next);
      },
      close,
      reload,
      say: (text: string) => setDone((before) => (text ? [...before, text] : [])),
      keepFocus,
      isDeciding,
    }),
    [close, reload, keepFocus, isDeciding],
  );
  return (
    <ActionsContext value={actions}>
      <div ref={status} role="status" tabIndex={-1} className="sticky top-2 z-10">
        {done.length > 0 && (
          <div className="mb-4 space-y-1 rounded-md border border-green-300 bg-green-50 px-3 py-2 text-green-900 shadow-sm">
            {done.map((text, index) => (
              <p key={index}>{text}</p>
            ))}
          </div>
        )}
      </div>
      {children}
      {dialog}
    </ActionsContext>
  );
}

/** Where a form reads again after an error, and what it does with what is there now. */
interface Latest<T> {
  /** Resolves to nothing if it can't be read. */
  reload: () => Promise<T | undefined>;
  use: (data: T) => void;
}

interface FormProps<T> {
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
  /** For what the form has shown and sends back. Without it, the page is just read again. */
  latest?: Latest<T>;
  /** A second button, which does more with the same inputs. It is then the main one. */
  also?: { submit: string; onSubmit: () => Promise<string>; isDisabled?: boolean };
}

/**
 * Inputs and the button that sends them. After success the page's data is read again before the
 * button is free. After an error everything stays as it was entered, and what is wrong with a field
 * is shown at the field whose `name` it has in the request.
 */
export function ActionForm<T>({
  submit,
  onSubmit,
  isDangerous = false,
  isSecondary = false,
  isDisabled = false,
  children,
  onCancel,
  onDone,
  latest,
  also,
}: FormProps<T>) {
  const { reload, say, keepFocus } = useActions();
  const hasSent = useRef(false);
  // A form can go away with what it did, and take the focus with it. In a dialog, closing that
  // decides where the focus goes, after this.
  useEffect(
    () => () => {
      if (hasSent.current) keepFocus();
    },
    [keepFocus],
  );
  // Still here with what it sent on the page: whatever takes it away later is something else.
  const [survived, setSurvived] = useState(0);
  useEffect(() => {
    hasSent.current = false;
  }, [survived]);
  const isAlso = useRef(false);
  const { busy, error, run, forget } = useAction(async () => {
    hasSent.current = false;
    say('');
    const done = await (isAlso.current && also ? also.onSubmit() : onSubmit());
    hasSent.current = true;
    await reload();
    say(done);
    setSurvived((times) => times + 1);
  });
  const [fields, setFields] = useState<string[]>([]);
  const claim = useCallback((name: string) => {
    setFields((names) => [...names, name]);
    return () => setFields((names) => names.toSpliced(names.indexOf(name), 1));
  }, []);
  const fieldContext = useMemo(() => ({ errors: fieldErrors(error), claim }), [error, claim]);
  // The error stays until the data is there to take its place.
  const lookAgain = async () => {
    if (!latest) {
      const data = await reload();
      if (data !== undefined) forget();
      return data;
    }
    const data = await latest.reload();
    if (data !== undefined) {
      forget();
      latest.use(data);
    }
    return data;
  };
  const start = async (withAlso: boolean) => {
    // Not while it runs: that would change which of the two it is.
    if (busy) return;
    isAlso.current = withAlso;
    if (await run()) onDone?.();
  };
  const send = (event: FormEvent) => {
    event.preventDefault();
    void start(false);
  };
  return (
    <form method="post" onSubmit={send} className="space-y-4">
      {children && (
        <FieldErrors value={fieldContext}>
          <fieldset disabled={busy} className="min-w-0 space-y-4">
            {children}
          </fieldset>
        </FieldErrors>
      )}
      {error !== null && <ErrorNote error={error} onReload={lookAgain} atFields={fields} />}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          look={isDangerous ? 'danger' : isSecondary ? 'secondary' : 'primary'}
          busy={busy}
          disabled={isDisabled}
        >
          {submit}
        </Button>
        {also && (
          <Button
            look="primary"
            busy={busy}
            disabled={also.isDisabled}
            onClick={() => void start(true)}
          >
            {also.submit}
          </Button>
        )}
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
export function ActionDialog<T>({ title, ...form }: { title: string } & FormProps<T>) {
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
    // Unlike the attribute `open`, this keeps the focus inside. Closing here does not give it back,
    // as the dialog is off the page by then: ActionArea does that.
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
