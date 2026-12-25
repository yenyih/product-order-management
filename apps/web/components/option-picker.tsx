'use client';

import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { Button } from './button';

/** A button that opens the options which can be added, and stays open for more than one. */
export function OptionPicker({
  submit,
  title,
  options,
  onAdd,
}: {
  /** On the button. */
  submit: string;
  title: string;
  /** `free`: how many products come with it. */
  options: { label: string; free: number }[];
  onAdd: (labels: string[]) => void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // A button goes away with its option, so the next one gets the focus.
  const [added, setAdded] = useState<{ index: number } | null>(null);
  useEffect(() => {
    if (!added) return;
    const left = list.current?.querySelectorAll<HTMLElement>('button') ?? [];
    const next = left[Math.min(added.index, left.length - 1)];
    (next ?? box.current!.querySelector('button'))?.focus();
  }, [added]);
  const add = (labels: string[], index: number) => {
    onAdd(labels);
    setAdded({ index });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && isOpen) {
      setIsOpen(false);
      box.current!.querySelector('button')!.focus();
      return;
    }
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    const all = [...(list.current?.querySelectorAll<HTMLElement>('button') ?? [])];
    const here = all.indexOf(document.activeElement as HTMLElement);
    if (step === undefined || here === -1) return;
    event.preventDefault();
    all[here + step]?.focus();
  };
  return (
    <div ref={box} onKeyDown={onKeyDown} className={isOpen ? 'w-full' : ''}>
      <Button aria-expanded={isOpen} aria-controls={id} onClick={() => setIsOpen(!isOpen)}>
        {submit}
      </Button>
      {isOpen && (
        <div
          ref={list}
          id={id}
          role="group"
          aria-label={title}
          className="mt-2 flex flex-wrap gap-1.5 rounded-lg border border-line bg-slate-50 p-2"
        >
          {options.map(({ label, free }, index) => (
            <button
              key={label}
              type="button"
              aria-description={free === 0 ? 'None of its products can be chosen' : undefined}
              title={free === 0 ? 'None of its products can be chosen' : undefined}
              onClick={() => add([label], index)}
              className={`min-h-8 rounded border border-slate-300 bg-white px-2 whitespace-nowrap hover:border-accent ${
                free === 0 ? 'border-dashed text-muted' : ''
              }`}
            >
              {label}
            </button>
          ))}
          {options.length > 1 && (
            <button
              type="button"
              onClick={() => add(options.map(({ label }) => label), 0)}
              className="min-h-8 rounded px-2 font-medium text-accent hover:underline"
            >
              Add all {options.length}
            </button>
          )}
          {options.length === 0 && <p className="text-muted">All of them are in the grid.</p>}
        </div>
      )}
    </div>
  );
}
