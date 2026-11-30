import {
  ensureActiveLedgerUser,
  LedgerUserAlreadyHasParty,
  type LedgerApi,
  type LedgerUserOptions,
} from '../canton/ledger.js';
import { dexIdentityProviderId } from '../platform/config.js';
import { HttpError } from '../platform/errors.js';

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
