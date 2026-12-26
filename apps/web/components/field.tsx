import {
  createContext,
  type InputHTMLAttributes,
  type ReactNode,
  type Ref,
  type SelectHTMLAttributes,
  useContext,
  useId,
  useLayoutEffect,
} from 'react';

const BOX =
  'min-h-9 w-full rounded-md border border-slate-400 bg-white px-2.5 py-1.5 text-base sm:text-sm ' +
  'disabled:bg-slate-100 aria-invalid:border-red-700';

/**
 * What the API found wrong, for the fields around which it is given. A field takes the one for its
 * `name`, and says that it has, so that it is not listed a second time.
 */
export const FieldErrors = createContext<{
  errors: Map<string, string>;
  /** Returns how to take it back. */
  claim: (name: string) => () => void;
} | null>(null);

function useFieldError(name: string | undefined, given: string | undefined): string | undefined {
  const fields = useContext(FieldErrors);
  const claim = fields?.claim;
  useLayoutEffect(() => (name ? claim?.(name) : undefined), [name, claim]);
  return given ?? (name ? fields?.errors.get(name) : undefined);
}

interface FieldProps {
  label: string;
  /** Only for screen readers, as where a table's heading says it already. */
  isLabelHidden?: boolean;
  hint?: ReactNode;
  /** What is wrong with what is in it. */
  error?: string;
}

/** The label above the input, and what is wrong and the hint under it. */
function Field({
  id,
  label,
  isLabelHidden = false,
  hint,
  error,
  children,
}: FieldProps & { id: string; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className={isLabelHidden ? 'sr-only' : 'mb-1 block font-medium'}>
        {label}
      </label>
      {children}
      {error && (
        <p id={`${id}-error`} className="mt-1 text-xs font-medium text-red-800">
          {error}
        </p>
      )}
      {hint && (
        <p id={`${id}-hint`} className="mt-1 text-xs text-muted">
          {hint}
        </p>
      )}
    </div>
  );
}

const describedBy = (id: string, { error, hint }: Pick<FieldProps, 'error' | 'hint'>) => ({
  'aria-invalid': error ? true : undefined,
  'aria-describedby':
    [error && `${id}-error`, hint && `${id}-hint`].filter(Boolean).join(' ') || undefined,
});

interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange'>, FieldProps {
  onChange?: (value: string) => void;
  ref?: Ref<HTMLInputElement>;
}

/** A label, its input, and a hint under it. */
export function TextField({ label, isLabelHidden, hint, error, onChange, ...input }: InputProps) {
  const id = useId();
  const problem = useFieldError(input.name, error);
  return (
    <Field id={id} label={label} isLabelHidden={isLabelHidden} hint={hint} error={problem}>
      <input
        {...input}
        {...describedBy(id, { error: problem, hint })}
        id={id}
        className={BOX}
        onChange={onChange && ((event) => onChange(event.target.value))}
      />
    </Field>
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

export function SelectField({ label, hint, error, options, onChange, ...select }: SelectProps) {
  const id = useId();
  const problem = useFieldError(select.name, error);
  return (
    <Field id={id} label={label} hint={hint} error={problem}>
      <select
        {...select}
        {...describedBy(id, { error: problem, hint })}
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
    </Field>
  );
}
