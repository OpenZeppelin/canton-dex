import { vi } from 'vitest';
import type { Contract, LedgerApi } from '../src/canton/ledger.js';

export type Routes = Record<string, unknown>;

/** Answers only the supplied Ledger API routes. */
export function createFakeLedger(routes: Routes) {
  const createMethod = (name: string) =>
    vi.fn((resource: string, args: object = {}) => {
      const reply = routes[`${name} ${resource}`];
      if (reply === undefined) return Promise.reject(new Error(`Unexpected ${name} ${resource}`));
      return Promise.resolve().then(() =>
        typeof reply === 'function' ? (reply as (args: object) => unknown)(args) : reply,
      );
    });
  const transport = { get: createMethod('GET'), post: createMethod('POST'), patch: createMethod('PATCH') };
  const api = {
    ...transport,
    loadLedgerEnd: async () =>
      ((await transport.get('/v2/state/ledger-end', { query: {} })) as { offset: number }).offset,
    async listConnectedSynchronizers(query: Parameters<LedgerApi['listConnectedSynchronizers']>[0]) {
      const { connectedSynchronizers = [] } = (await transport.get('/v2/state/connected-synchronizers', { query })) as {
        connectedSynchronizers?: Awaited<ReturnType<LedgerApi['listConnectedSynchronizers']>>;
      };
      return connectedSynchronizers;
    },
  } as LedgerApi;
  return { api, transport };
}

/** An active contract as the ledger adapter returns it. */
export const createContract = (
  templateId: string,
  contractId: string,
  value: object,
  signatories: readonly string[] = [],
): Contract => ({
  templateId,
  contractId,
  value: value as Contract['value'],
  createdEventBlob: `${contractId}-blob`,
  createdAt: '2026-01-01T00:00:00Z',
  signatories,
});

export const createActAs = (party: string) => ({ kind: { CanActAs: { value: { party } } } });

export const createReadAs = (party: string) => ({ kind: { CanReadAs: { value: { party } } } });

export const createCantonError = (fields: object) => Object.assign(new Error('Canton error'), fields);
