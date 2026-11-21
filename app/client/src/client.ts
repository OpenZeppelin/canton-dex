import { getJson } from './core/http.js';

/** Creates a client for the DEX backend at `baseUrl`. */
export function createDexClient({ baseUrl }: { baseUrl: string }) {
  return {
    /** Returns the Canton Ledger API version reported by the DEX backend. */
    async getLedgerVersion() {
      const body = await getJson(baseUrl, '/v1/ledger/version') as { version?: unknown } | null;
      const version = body?.version;
      if (typeof version !== 'string' || !version.trim()) {
        throw new Error('DEX API returned an invalid ledger version');
      }
      return { version };
    },
    // TODO: Expose pool queries.
  };
}

export type DexClient = ReturnType<typeof createDexClient>;
