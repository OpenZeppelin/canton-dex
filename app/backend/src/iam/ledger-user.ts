import type { LedgerCommonSchemas } from '@canton-network/wallet-sdk';
import { ensureActiveLedgerUser, type LedgerApi } from '../canton/ledger.js';
import { dexIdentityProviderId } from '../platform/config.js';

/**
 * Creates a Ledger API user in the DEX identity provider. Traders start with no party or rights.
 * If the operator service user already exists, its identity must match before it receives any rights.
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
