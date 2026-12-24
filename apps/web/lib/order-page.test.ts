import { encode } from 'uqr';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { manualCode, qrImage } from './order-page.ts';
import { readOrderPage } from './server/order-page.ts';

const LPA = 'LPA:1$rsp.example$0A1B-2C3D';

describe('manualCode', () => {
  it('takes the code apart', () => {
    expect(manualCode(LPA)).toEqual({ address: 'rsp.example', activationCode: '0A1B-2C3D' });
    expect(manualCode(`${LPA}$1.2.3$1`)?.activationCode).toBe('0A1B-2C3D');
  });

  it.each(['', 'https://example.com', 'LPA:1$rsp.example', 'LPA:1$$x'])('is null for %j', (code) =>
    expect(manualCode(code)).toBeNull(),
  );
});

it('qrImage draws every dark square, and does not hold the code as text', () => {
  const image = qrImage(LPA);
  expect(image).toMatch(/^data:image\/svg\+xml;base64,/);
  const svg = atob(image.split(',')[1]!);
  expect(svg).not.toContain('rsp.example');
  const dark = encode(LPA, { ecc: 'M', border: 4 }).data.flat().filter(Boolean).length;
  expect(svg.match(/M\d+,\d+h\d+v\d+h-\d+z/g)).toHaveLength(dark);
});

describe('readOrderPage', () => {
  const token = 'a'.repeat(43);
  const answer = (reply: () => Promise<Response>) => {
    vi.stubEnv('API_URL', 'http://api:3000');
    vi.stubGlobal('fetch', vi.fn(reply));
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('asks the API', async () => {
    answer(async () => Response.json({ items: [] }));
    expect(await readOrderPage(token)).toEqual({ items: [] });
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toBe(
      `http://api:3000/v1/order-page/${token}`,
    );
  });

  it.each(['', 'short', '../../admin/orders', `${token}/x`, `${token}%2f`])(
    'does not ask it about %j, which is no token',
    async (other) => {
      answer(async () => Response.json({}));
      expect(await readOrderPage(other)).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('is null for an unknown token', async () => {
    answer(async () => new Response('{}', { status: 404 }));
    expect(await readOrderPage(token)).toBeNull();
  });

  it.each([
    ['is down', () => Promise.reject(new Error(`connect to /${token} failed`))],
    ['fails', async () => new Response('', { status: 500 })],
    ['redirects', async () => new Response('', { status: 302 })],
  ])('throws without the token if the API %s', async (_, reply) => {
    answer(reply);
    const error = await readOrderPage(token).catch((reason: unknown) => reason as Error);
    expect(error).toBeInstanceOf(Error);
    expect(JSON.stringify([(error as Error).stack, (error as Error).cause])).not.toContain(token);
  });
});
