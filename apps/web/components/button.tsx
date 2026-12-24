import type { ButtonHTMLAttributes } from 'react';

const LOOKS = {
  primary: 'border-accent bg-accent text-white hover:bg-accent-strong',
  secondary: 'border-slate-300 bg-white text-slate-800 hover:bg-slate-100',
  danger: 'border-red-700 bg-red-700 text-white hover:bg-red-800',
};

interface Props extends ButtonHTMLAttributes<HTMLButtonElement> {
  look?: keyof typeof LOOKS;
  /** While its work is going on: it can't be pressed again. */
  busy?: boolean;
}

export function Button({ look = 'secondary', busy = false, disabled, children, ...rest }: Props) {
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled || busy}
      aria-busy={busy}
      className={`inline-flex min-h-9 items-center justify-center rounded-md border px-3 py-1.5 font-medium disabled:cursor-not-allowed disabled:opacity-60 ${LOOKS[look]}`}
    >
      {busy ? 'Working…' : children}
    </button>
  );
}
