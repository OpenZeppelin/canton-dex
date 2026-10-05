import type { BackendFixture } from '../integration/support/backend.js';
import { text } from './json.js';

/** Quotes and prepares a request with the named public constraints. */
export async function prepareRequest(
  test: BackendFixture,
  token: string,
  root: string,
  input: unknown,
  constraints: readonly string[],
  deadline?: string,
): Promise<unknown> {
  const quote = await test.request('POST', `${root}/quote`, token, input, 200);
  return test.request(
    'POST',
    `${root}/prepare`,
    token,
    {
      quoteId: text(quote, 'quoteId'),
      ...Object.fromEntries(constraints.map((field) => [field, text(quote, field)])),
      settlementDeadline: deadline ?? text(quote, 'settlementDeadline'),
    },
    200,
  );
}
