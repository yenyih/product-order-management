import { startStack } from './stack.ts';

/** The tests run in another process, which gets these variables. */
export default async function setup() {
  const { webUrl, apiUrl, mocksUrl, stop } = await startStack();
  Object.assign(process.env, { E2E_WEB_URL: webUrl, E2E_API_URL: apiUrl, E2E_MOCKS_URL: mocksUrl });
  return stop;
}
