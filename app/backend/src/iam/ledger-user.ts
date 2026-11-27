import type { LedgerCommonSchemas } from '@canton-network/wallet-sdk';
import { ensureActiveLedgerUser } from '../canton/external-parties.js';
import type { LedgerApi } from '../canton/ledger.js';
import { dexIdentityProviderId } from '../platform/config.js';

/**
 * Creates a Ledger API user under the DEX issuer. Human accounts start with no rights and no party.
 * For the operator service it verifies any existing identity before granting the requested rights.
 */
export async function ensureDexLedgerUser(
  api: LedgerApi,
  userId: string,
  rights: LedgerCommonSchemas['Right'][] = [],
  primaryParty?: string,
): Promise<void> {
  if (!(await ensureActiveLedgerUser(api, userId, dexIdentityProviderId, rights, primaryParty))) {
    throw new Error('The Ledger API user does not match the active DEX identity');
  }
}
