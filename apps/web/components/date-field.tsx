'use client';

import { type KeyboardEvent, useRef, useState } from 'react';
import { isLikelyDay } from '@/lib/format';
import { TextField } from './field';

const problemWith = (day: string) =>
  day && !isLikelyDay(day) ? 'Use a year from 2000 to 2099.' : undefined;

/**
 * A day, such as "2026-12-24", or "" for none. A date input reports a date from the first digit of
 * the year on, so what is typed is kept here, and given out when the field is left or Enter is
 * pressed. A whole date that is picked is given out at once. Only the years 2000 to 2099 are.
 */
export function DateField({
  label,
  value,
  error,
  isRequired = false,
  onChange,
}: {
  label: string;
  value: string;
  /** What the API found wrong with it. */
  error?: string;
  /** There always is one: emptying the field gives nothing out, and Escape brings `value` back. */
  isRequired?: boolean;
  onChange: (day: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const isTyping = useRef(false);
  const [draft, setDraft] = useState(value);
  const [problem, setProblem] = useState(() => problemWith(value));
  // Follows `value`, as after "back".
  const [followed, setFollowed] = useState(value);
  if (value !== followed) {
    setFollowed(value);
    setDraft(value);
    setProblem(problemWith(value));
  }

  // What is typed is given out or dropped, so a date may be picked next.
  const apply = () => {
    isTyping.current = false;
    const { value: day, validity } = input.current!;
    // Something is in it, but it is no date: it says nothing to filter by.
    const isPart = validity.badInput || (isRequired && !day);
    const howOn = isRequired ? 'Enter the whole date.' : 'Enter the whole date, or clear it.';
    const wrong = isPart ? howOn : problemWith(day);
    setProblem(wrong);
    if (!wrong && day !== value) onChange(day);
  };
  const clear = () => {
    isTyping.current = false;
    const next = isRequired ? value : '';
    // Also empties a half typed date, for which the input has no value yet.
    input.current!.value = next;
    input.current!.focus();
    setDraft(next);
    setProblem(undefined);
    if (value !== next) onChange(next);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      apply();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      clear();
    } else if (event.key !== 'Tab' && event.key !== 'Shift') {
      isTyping.current = true;
    }
  };
  return (
    <div className="relative w-40">
      <TextField
        ref={input}
        label={label}
        type="date"
        min="2000-01-01"
        max="2099-12-31"
        value={draft}
        error={problem ?? error}
        onChange={(day) => {
          setDraft(day);
          setProblem(undefined);
          if (!isTyping.current) apply();
        }}
        onKeyDown={onKeyDown}
        onPointerDown={() => (isTyping.current = false)}
        onBlur={apply}
      />
      {/* On the label's line, so that nothing moves when it comes and goes. */}
      {!isRequired && (draft || value || problem) && (
        <button
          type="button"
          aria-label={`Clear ${label}`}
          // Pressing it must not leave the field first, which would apply what is to go.
          onMouseDown={(event) => event.preventDefault()}
          onClick={clear}
          className="absolute top-0 right-0 rounded px-1 text-accent hover:underline"
        >
          Clear
        </button>
      )}
    </div>
  );
}
