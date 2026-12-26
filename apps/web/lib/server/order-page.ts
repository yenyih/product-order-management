import type { OrderPage } from '../order-page.ts';

const TOKEN = /^[\w-]{43}$/;
const TIMEOUT_MS = 10_000;

/**
 * Reads a buyer's page from the API, on the server. Null if the link opens nothing. Whoever has the
 * token can install the eSIMs, so no error repeats it.
 */
export async function readOrderPage(token: string): Promise<OrderPage | null> {
  if (!TOKEN.test(token)) return null;
  const response = await fetch(new URL(`/v1/order-page/${token}`, process.env.API_URL), {
    cache: 'no-store',
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => {
    throw new Error('The API could not be reached for a buyer’s page');
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`The API answered ${response.status} for a buyer’s page`);
  return (await response.json()) as OrderPage;
}
