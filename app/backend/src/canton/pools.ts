import { accountParty, requireRole } from '../iam/accounts.js';
import type { Caller } from '../iam/authentication.js';
import type { ReviewPools } from '../onboarding/store.js';
import { ledgerApiUrl, operatorCredentials } from '../platform/config.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import { Ledger, object, text } from './ledger.js';
import { packages } from './packages.js';

export const operatorLedger = new Ledger(ledgerApiUrl, operatorCredentials);

/** Reads pools as the provisioned DVV. Returns null when the party has no active venue delegation. */
export async function delegatedPools(party: string) {
  const { rights = [] } = await (await operatorLedger.sdk()).user.rights.list();
  if (!rights.some(({ kind }) => kind && 'CanActAs' in kind && kind.CanActAs.value.party === party)) return null;
  const readers = rights.flatMap(({ kind }) => kind && 'CanReadAs' in kind ? [kind.CanReadAs.value.party] : [])
    .filter((reader) => reader !== party);
  const [dvv] = readers;
  if (!dvv || readers.length !== 1) throw new HttpError(503, 'Expected one venue DVV in the operator service read rights');

  const p = await packages();
  const contracts = (await operatorLedger.contracts(dvv, [p.delegation, p.pool, p.config])).filter((c) => c.value.dvv === dvv);
  const delegations = contracts.filter((c) => c.templateId === p.delegation.id && c.value.venueOperator === party);
  if (!delegations.length) return null;
  const pools = new Map(contracts.filter((c) => c.templateId === p.pool.id).map((c) => [c.contractId, c]));
  return contracts.flatMap((config) => {
    if (config.templateId !== p.config.id || config.value.venueOperator !== party) return [];
    const poolId = text(config.value.poolCid);
    const pool = pools.get(poolId);
    if (!pool) return [];
    const base = text(object(object(pool.value.baseToken).instrument).id);
    const quote = text(object(object(pool.value.quoteToken).instrument).id);
    return delegations.map(({ contractId: delegationCid }) => ({ poolId, name: `${base}/${quote}`, dvv, configCid: config.contractId, delegationCid }));
  });
}

/**
 * Lists pools the caller can review, or returns null when the venue has not delegated to them.
 * Requires an OPERATOR account bound to the service user's primary party and reads
 * the ledger with the configured service identity.
 */
export async function operatorPools(db: Db, caller: Caller): Promise<ReviewPools> {
  requireRole(caller.account, 'OPERATOR');
  const party = await accountParty(db, caller.account.id);
  if (party === null || party !== await operatorLedger.primaryParty()) throw new AccessDenied();
  return (await delegatedPools(party))?.map(({ poolId, name }) => ({ poolId, name })) ?? null;
}
