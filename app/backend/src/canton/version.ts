import { ledgerApiUrl } from '../platform/config.js';

const ledgerApi = new URL(ledgerApiUrl);
if (!['http:', 'https:'].includes(ledgerApi.protocol) || ledgerApi.username || ledgerApi.password) {
  throw new Error('DEX_LEDGER_API_URL must be an HTTP(S) URL without credentials');
}
const versionUrl = `${ledgerApi.origin}${ledgerApi.pathname.replace(/\/$/, '')}/v2/version`;

/** Reads the Ledger API version from the configured Canton participant. */
export async function getLedgerVersion(): Promise<string | undefined> {
  const response = await fetch(versionUrl, { signal: AbortSignal.timeout(3_000) });
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }

  const body: unknown = await response.json();
  const version = typeof body === 'object' && body !== null && 'version' in body ? body.version : undefined;
  if (typeof version === 'string' && version.trim()) return version;
}
