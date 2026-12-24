import { type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, useId } from 'react';

const BOX =
  'min-h-9 w-full rounded-md border border-slate-400 bg-white px-2.5 py-1.5 text-base sm:text-sm disabled:bg-slate-100';

interface FieldProps {
  label: string;
  hint?: ReactNode;
}

interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange'>, FieldProps {
  onChange?: (value: string) => void;
}

/** A label, its input, and a hint under it. */
export function TextField({ label, hint, onChange, ...input }: InputProps) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block font-medium">
        {label}
      </label>
      <input
        {...input}
        id={id}
        className={BOX}
        aria-describedby={hint ? `${id}-hint` : undefined}
        onChange={onChange && ((event) => onChange(event.target.value))}
      />
      {hint && (
        <p id={`${id}-hint`} className="mt-1 text-xs text-muted">
          {hint}
        </p>
      )}
    </div>
  );
}

/** Money as text with at most 2 decimals, which is how the API takes it. Never a number. */
export function AmountField(props: Omit<InputProps, 'type' | 'inputMode' | 'pattern' | 'title'>) {
  return (
    <TextField
      {...props}
      inputMode="decimal"
      autoComplete="off"
      pattern="\d{1,10}(\.\d{1,2})?"
      title="An amount such as 17.28"
    />
  );
}

interface SelectProps
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'onChange'>, FieldProps {
  /** Value and text. */
  options: [string, string][];
  onChange: (value: string) => void;
}

export function SelectField({ label, hint, options, onChange, ...select }: SelectProps) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block font-medium">
        {label}
      </label>
      <select
        {...select}
        id={id}
        className={BOX}
        onChange={(event) => onChange(event.target.value)}
      >
        {options.map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </select>
      {hint && <p className="mt-1 text-xs text-muted">{hint}</p>}
    </div>
  );
}
