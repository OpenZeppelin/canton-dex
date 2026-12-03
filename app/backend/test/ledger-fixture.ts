import { vi } from 'vitest';
import type { LedgerApi } from '../src/canton/ledger.js';

export type Routes = Record<string, unknown>;

/** Answers only the supplied Ledger API routes. */
export function fakeLedger(routes: Routes) {
  const method = (name: string) =>
    vi.fn((resource: string, args: object = {}) => {
      const reply = routes[`${name} ${resource}`];
      if (reply === undefined) return Promise.reject(new Error(`Unexpected ${name} ${resource}`));
      return Promise.resolve().then(() =>
        typeof reply === 'function' ? (reply as (args: object) => unknown)(args) : reply,
      );
    });
  const transport = { get: method('GET'), post: method('POST'), patch: method('PATCH') };
  const api = {
    ...transport,
    async connectedSynchronizers(query: Parameters<LedgerApi['connectedSynchronizers']>[0]) {
      const { connectedSynchronizers = [] } = (await transport.get('/v2/state/connected-synchronizers', { query })) as {
        connectedSynchronizers?: Awaited<ReturnType<LedgerApi['connectedSynchronizers']>>;
      };
      return connectedSynchronizers;
    },
  } as LedgerApi;
  return { api, transport };
}
