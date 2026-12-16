import {
  createLedgerForCaller,
  ensureActiveLedgerUser,
  getReadableParties,
  LedgerUserAlreadyHasParty,
  listUserRights,
  type LedgerApi,
  type LedgerUserOptions,
} from '../canton/ledger.js';
import { dexIdentityProviderId, ledgerApiUrl } from '../platform/config.js';
import { HttpError } from '../platform/errors.js';
import type { Caller } from './authentication.js';

/**
 * Creates a Ledger API user in the DEX identity provider. Traders start with no party or rights.
 * If the operator service user already exists, its identity must match before it receives any rights.
 */
export async function ensureDexLedgerUser(api: LedgerApi, userId: string, options?: LedgerUserOptions): Promise<void> {
  const active = await ensureActiveLedgerUser(api, userId, dexIdentityProviderId, options).catch((error: unknown) => {
    if (error instanceof LedgerUserAlreadyHasParty) {
      throw new HttpError(
        409,
        'Your Ledger API user already has a primary party. Choose “Use an existing party” to connect it.',
      );
    }
    throw error;
  });
  if (!active) {
    throw new HttpError(403, 'The Ledger API user does not match the active DEX identity');
  }
}

/**
 * The trader's own Ledger API client when the trader's Ledger API user can read as the party, so a read can filter by
 * that party. A Snap wallet's registered party always qualifies. A linked party qualifies only when the DEX login is
 * also its CIP-0103 wallet's user on this participant; without such a user, or when its rights cannot be read, there is
 * none and the caller falls back to what the venue's own parties observe.
 */
export async function findPartyReader(trader: Caller, party: string): Promise<LedgerApi | undefined> {
  const api = createLedgerForCaller(ledgerApiUrl, trader.accessToken);
  const rights = await listUserRights(api, trader.account.subject).catch(() => []);
  const readable = getReadableParties(rights);
  return readable.scope === 'any' || readable.parties.includes(party) ? api : undefined;
}
