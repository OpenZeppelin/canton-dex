import { ensureActiveLedgerUser, type LedgerApi, type LedgerUserOptions } from '../canton/ledger.js';
import { dexIdentityProviderId } from '../platform/config.js';
import { HttpError } from '../platform/errors.js';

/**
 * Creates a Ledger API user in the DEX identity provider. Traders start with no party or rights.
 * If the operator service user already exists, its identity must match before it receives any rights.
 */
export async function ensureDexLedgerUser(api: LedgerApi, userId: string, options?: LedgerUserOptions): Promise<void> {
  if (!(await ensureActiveLedgerUser(api, userId, dexIdentityProviderId, options))) {
    throw new HttpError(403, 'The Ledger API user does not match the active DEX identity');
  }
}
