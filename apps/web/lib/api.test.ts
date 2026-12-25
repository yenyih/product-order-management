import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiFetch, apiPost, isUnsure, withQuery } from './api.ts';

const assign = vi.fn();
const answer = (status: number, body: string) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(status === 204 ? null : body, { status })),
  );
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => expect.unreachable('it worked'),
    (error: unknown) => error as ApiError,
  );

beforeEach(() => {
  assign.mockClear();
  vi.stubGlobal('window', { location: { pathname: '/orders', search: '?a=1', assign } });
});
afterEach(() => vi.unstubAllGlobals());

describe('apiFetch', () => {
  it('returns the answer, with money as the text it was', async () => {
    answer(200, '{"grossMyr":"17.20"}');
    expect(await apiFetch('/admin/orders/1')).toEqual({ grossMyr: '17.20' });
  });

  it.each([200, 204])('returns nothing for an empty answer with %i', async (status) => {
    answer(status, '');
    expect(await apiFetch('/admin/x')).toBeUndefined();
  });

  it('sends JSON', async () => {
    answer(200, '{}');
    await apiPost('/admin/x', { a: '1' });
    expect(fetch).toHaveBeenCalledWith('/admin/x', {
      method: 'POST',
      body: '{"a":"1"}',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal: expect.any(AbortSignal) as AbortSignal,
    });
  });

  it.each([
    ['30 seconds', undefined, 30_000],
    ['as long as it was told', 120_000, 120_000],
  ])('gives up after %s', async (_, given, expected) => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_path: string, { signal }: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason as Error));
          }),
      ),
    );
    const failed = vi.fn();
    const asking = apiFetch('/admin/x', {}, given).catch(failed);
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await asking;
    expect(failed.mock.calls[0]![0]).toMatchObject({
      status: 0,
      code: 'TIMEOUT',
      message: expect.stringMatching(/did not answer in time.*whether it was saved/) as string,
    });
    vi.useRealTimers();
  });

  it.each([400, 403, 404, 409, 429, 503])('throws the error of the API with %i', async (status) => {
    answer(status, '{"code":"SOME_CODE","message":"In words","details":["A"]}');
    const error = await failure(apiFetch('/admin/x'));
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, code: 'SOME_CODE', message: 'In words', details: ['A'] });
    expect(assign).not.toHaveBeenCalled();
  });

  it.each([
    'Internal Server Error',
    '<html>',
    '',
    'null',
    '{"error":"x"}',
    '{"code":5,"message":"x"}',
  ])('says that the server is not working if the answer is not the API’s: %j', async (body) => {
    answer(500, body);
    const error = await failure(apiFetch('/admin/x'));
    expect(error).toMatchObject({ status: 500, code: 'NO_ANSWER' });
    expect(error.message).toMatch(/not working right now.*reload to see whether it was saved/);
  });

  it('says that the server could not be reached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))),
    );
    expect(await failure(apiFetch('/admin/x'))).toMatchObject({ status: 0, code: 'NO_CONNECTION' });
  });

  it('goes to the login without a session, and leaves no error behind', async () => {
    answer(401, '{"code":"UNAUTHORIZED","message":"Log in first"}');
    const settled = vi.fn();
    void apiFetch('/admin/x').then(settled, settled);
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/login?next=%2Forders%3Fa%3D1'));
    expect(settled).not.toHaveBeenCalled();
  });

  it('shows a wrong password as an error', async () => {
    answer(401, '{"code":"WRONG_LOGIN","message":"Wrong email or password"}');
    expect(await failure(apiFetch('/admin/auth/login'))).toMatchObject({ code: 'WRONG_LOGIN' });
    expect(assign).not.toHaveBeenCalled();
  });
});

it('withQuery leaves out what is empty, and encodes the rest', () => {
  expect(withQuery('/x', { a: '1&2', b: '', c: undefined })).toBe('/x?a=1%262');
  expect(withQuery('/x', {})).toBe('/x');
});

it('is unsure about what was sent unless the API itself has refused it', () => {
  expect(isUnsure(new ApiError(0, 'TIMEOUT', ''))).toBe(true);
  expect(isUnsure(new ApiError(502, 'NO_ANSWER', ''))).toBe(true);
  expect(isUnsure(new TypeError('no such thing'))).toBe(true);
  expect(isUnsure(new ApiError(503, 'SERVICE_UNAVAILABLE', ''))).toBe(true);
  expect(isUnsure(new ApiError(409, 'BELOW_COST', ''))).toBe(false);
  // Too many asked at once, and this one was turned away before it began.
  expect(isUnsure(new ApiError(503, 'BUSY', ''))).toBe(false);
});
