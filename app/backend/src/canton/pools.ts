import { accountParty, requireRole } from '../iam/accounts.js';
import type { Caller } from '../iam/authentication.js';
import type { ReviewPool } from '../onboarding/store.js';
import { ledgerApiUrl, operatorCredentials } from '../platform/config.js';
import type { Db } from '../platform/database.js';
import { AccessDenied } from '../platform/errors.js';
import { Ledger, object, text } from './ledger.js';
import { packages } from './packages.js';

export const operatorLedger = new Ledger(ledgerApiUrl, operatorCredentials);

/** Resolves the current configuration and delegation used to grant each pool. */
export async function delegatedPools(party: string) {
  const p = await packages();
  const delegations = (await operatorLedger.contracts(party, [p.delegation]))
    .filter((contract) => contract.value.venueOperator === party);
  const byVenue = await Promise.all(delegations.map(async (delegation) => {
    const dvv = text(delegation.value.dvv);
    const contracts = await operatorLedger.contracts(dvv, [p.pool, p.config]);
    const pools = new Map(contracts.filter((c) => c.templateId === p.pool.id).map((c) => [c.contractId, c]));
    return contracts.flatMap((config) => {
      if (config.templateId !== p.config.id || config.value.venueOperator !== party || config.value.dvv !== dvv) return [];
      const poolId = text(config.value.poolCid);
      const pool = pools.get(poolId);
      if (!pool || pool.value.dvv !== dvv) return [];
      const base = text(object(object(pool.value.baseToken).instrument).id);
      const quote = text(object(object(pool.value.quoteToken).instrument).id);
      return [{ poolId, name: `${base}/${quote}`, dvv, configCid: config.contractId, delegationCid: delegation.contractId }];
    });
  }));
  return byVenue.flat();
}

/**
 * Lists pools the caller can review under the current configuration and delegation.
 * Requires an OPERATOR account bound to the service user's primary party and reads
 * the ledger with the configured service identity.
 */
export async function operatorPools(db: Db, caller: Caller): Promise<readonly ReviewPool[]> {
  requireRole(caller.account, 'OPERATOR');
  const party = await accountParty(db, caller.account.id);
  if (party === null || party !== await operatorLedger.primaryParty()) throw new AccessDenied();
  return (await delegatedPools(party)).map(({ poolId, name }) => ({ poolId, name }));
}
