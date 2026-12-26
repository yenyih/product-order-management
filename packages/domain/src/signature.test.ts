import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { SignatureLimitError, signatureBase, signProvider, verifyProvider } from './signature.js';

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

describe('a body that is costly to sign', () => {
  const secret = 'test-secret';
  const KB = 1024;
  const sign = 'a'.repeat(32);

  /** Checks the body in a thread with a small heap, which dies if the check needs more. */
  const verifyInSmallHeap = (json: string) =>
    new Promise<{ accepted: boolean; ms: number }>((resolve, reject) => {
      const worker = new Worker(
        `const { parentPort, workerData } = require('node:worker_threads');
         import(workerData.module).then(({ verifyProvider }) => {
           const body = JSON.parse(workerData.json);
           const start = performance.now();
           const accepted = verifyProvider(body, 'test-secret');
           parentPort.postMessage({ accepted, ms: performance.now() - start });
         });`,
        {
          eval: true,
          workerData: { module: new URL('./signature.ts', import.meta.url).href, json },
          resourceLimits: { maxOldGenerationSizeMb: 96 },
        },
      );
      worker.once('message', resolve).once('error', reject);
    });

  /** One long key, whose text belongs to every number in its list. */
  const longKey = (keyLength: number, bytes: number, sent: string) => {
    const count = Math.floor((bytes - keyLength - 60) / 2);
    return `{"sign":"${sent}","${'k'.repeat(keyLength)}":[${Array(count).fill(1).join()}]}`;
  };
  const deep = (depth: number, sent: string) =>
    `{"sign":"${sent}","data":${'['.repeat(depth)}1${']'.repeat(depth)}}`;

  it.each([
    ['a 10,000-character key in 100 KB', longKey(10_000, 100 * KB, sign)],
    ['the same with a sign that is none', longKey(10_000, 100 * KB, 'x')],
    ['a 20,000-character key in 1 MB', longKey(20_000, KB * KB, sign)],
    ['the same with a sign that is none', longKey(20_000, KB * KB, 'x')],
    ['1 MB of tiny values', longKey(1, KB * KB, sign)],
    ['1 MB of empty lists', `{"sign":"${sign}","data":[${Array(349_000).fill('[]').join()}]}`],
    ['3,000 levels', deep(3000, sign)],
    ['levels with a long key each', `${'{"' + 'k'.repeat(1000) + '":'}`.repeat(900) + '1' + '}'.repeat(900)],
  ])('is refused quickly and in little memory: %s', async (_, json) => {
    const { accepted, ms } = await verifyInSmallHeap(json);
    expect(accepted).toBe(false);
    expect(ms).toBeLessThan(250);
  });

  it('is not looked at without a sign of the right form', () => {
    const read = vi.fn((target: object) => Reflect.ownKeys(target));
    for (const bad of [undefined, '', 'x', sign.slice(1), `${sign}a`, 'g'.repeat(32)]) {
      expect(verifyProvider(new Proxy({ sign: bad }, { ownKeys: read }), secret)).toBe(false);
    }
    expect(read).not.toHaveBeenCalled();
    verifyProvider(new Proxy({ sign }, { ownKeys: read }), secret);
    expect(read).toHaveBeenCalled();
  });

  it('is not signed either', () => {
    const nested = JSON.parse(deep(20, sign)) as unknown;
    for (const body of [JSON.parse(longKey(20_000, KB * KB, sign)) as unknown, nested]) {
      expect(() => signProvider(body, secret)).toThrow(SignatureLimitError);
    }
  });

  it('leaves room for a genuine event of 1 MB', async () => {
    const entry = (index: number) => ({
      orderNo: `PV2025111011110402${index}`,
      channelOrderNo: `SHP-240601ABC-${index}`,
      iccid: `89972502300001${100_000 + index}`,
      orderStatus: 'INUSE',
      statusChangeTime: '2025-11-12T10:30:00Z',
    });
    const profile = (index: number) => ({
      iccid: `89972502300001${100_000 + index}`,
      state: 'Installed',
      installCount: '1',
      updateTime: '2025-11-12T09:00:01Z',
      iccidOrderList: [`PV2025111011110402${index}`],
    });
    for (const make of [entry, profile]) {
      const data = [];
      for (let size = 0; size < 1000 * KB; size += JSON.stringify(make(data.length)).length + 1) {
        data.push(make(data.length));
      }
      const body = { code: '0000', msg: 'success', data: { eventType: 5, data } };
      const json = JSON.stringify({ ...body, sign: signProvider(body, secret) });
      expect(json.length).toBeGreaterThan(1000 * KB);
      // eslint-disable-next-line no-await-in-loop -- one at a time, to measure each
      expect((await verifyInSmallHeap(json)).accepted).toBe(true);
    }
  });
});
