import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SelectField, TextField } from './field';

const select = (more: { hint?: string; error?: string }) =>
  renderToStaticMarkup(
    createElement(SelectField, {
      label: 'Channel',
      options: [['', 'All']],
      onChange: () => {},
      ...more,
    }),
  );
/** The texts that `aria-describedby` points at. */
const description = (html: string) =>
  (/aria-describedby="([^"]*)"/.exec(html)?.[1] ?? '')
    .split(' ')
    .filter((id) => id)
    .map((id) => new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(html)?.[1]);

describe('a field', () => {
  it('links the hint of a select', () => {
    expect(description(select({ hint: 'Where it was sold' }))).toEqual(['Where it was sold']);
  });

  it('links and marks what is wrong with it', () => {
    const html = select({ hint: 'Where', error: 'Choose one' });
    expect(description(html)).toEqual(['Choose one', 'Where']);
    expect(html).toContain('aria-invalid="true"');
    const reason = createElement(TextField, { label: 'Reason', error: 'Empty' });
    expect(description(renderToStaticMarkup(reason))).toEqual(['Empty']);
  });
});
