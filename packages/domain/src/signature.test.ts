import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signatureBase, signProvider, verifyProvider } from './signature.js';

const md5 = (text: string) => createHash('md5').update(text, 'utf8').digest('hex');

describe('signatureBase', () => {
  it('matches the provider example', () => {
    expect(signatureBase({ foo: 1, bar: 2, foo_bar: 3, foobar: 4, sign: 'x' })).toBe(
      'bar2foo1foo_bar3foobar4',
    );
  });

  it('uses dot paths and array indexes, and skips empty values', () => {
    expect(
      signatureBase({
        data: { eventType: 5, data: [{ iccid: 'A' }, { iccid: 'B' }] },
        msg: '',
        x: null,
      }),
    ).toBe('data.data.0.iccidAdata.data.1.iccidBdata.eventType5');
  });

  it('skips empty values at any depth but keeps 0 and false', () => {
    expect(signatureBase({ a: { b: null, c: undefined, d: '', e: 0, f: false }, g: [null, 'x'] })).toBe(
      'a.e0a.ffalseg.1x',
    );
  });

  it('leaves out only the top-level sign', () => {
    expect(signatureBase({ sign: 'x', data: { sign: 'y' } })).toBe('data.signy');
  });

  it('sorts by code unit, not by locale', () => {
    expect(signatureBase({ b: 1, B: 2, _: 3 })).toBe('B2_3b1');
  });
});

describe('signProvider and verifyProvider', () => {
  const secret = 'test-secret';
  const body = { code: '0000', msg: 'success', data: { plan: 'Malaysia – 1GB 香港' } };
  const signed = { ...body, sign: signProvider(body, secret) };

  it('is md5 of secret + base + secret, hashed as UTF-8', () => {
    expect(signed.sign).toBe(md5(`${secret}${signatureBase(body)}${secret}`));
    expect(signed.sign).toMatch(/^[0-9a-f]{32}$/);
  });

  it('accepts its own signature', () => {
    expect(verifyProvider(signed, secret)).toBe(true);
  });

  it('refuses a missing, short, long or altered sign', () => {
    const altered = (signed.sign.startsWith('0') ? '1' : '0') + signed.sign.slice(1);
    for (const sign of [undefined, '', signed.sign.slice(1), `${signed.sign}0`, altered]) {
      expect(verifyProvider({ ...body, sign }, secret)).toBe(false);
    }
  });

  it('refuses an altered body or the wrong secret', () => {
    const tampered = { ...signed, msg: 'failed' };
    expect(verifyProvider(tampered, secret)).toBe(false);
    expect(verifyProvider(signed, 'other-secret')).toBe(false);
  });

  it('refuses everything when the secret is empty', () => {
    expect(verifyProvider({ ...body, sign: signProvider(body, '') }, '')).toBe(false);
  });

  it('returns false, without throwing, on odd input', () => {
    const circular: Record<string, unknown> = { sign: signed.sign };
    circular.self = circular;
    const odd = [null, undefined, 'text', 7, [], { sign: 42 }, { sign: 'é'.repeat(32) }, circular];
    for (const input of odd) {
      expect(verifyProvider(input as never, secret)).toBe(false);
    }
  });
});
