import type { PoolSummary } from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import { accountParty } from '../iam/store.js';
import { ledgerApiUrl, operatorCredentials } from '../platform/config.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import { Ledger, requireObject, requireText } from '../canton/ledger.js';
import { packages } from './packages.js';

/** The participant connection shared by operations that use the venue operator's service credentials. */
export const operatorLedger = new Ledger(ledgerApiUrl, operatorCredentials);

/** The venue DVV the operator service reads as, or null when the service cannot act as this operator party. */
export async function venueDvv(operator: string): Promise<string | null> {
  const { rights = [] } = await (await operatorLedger.sdk()).user.rights.list();
  if (!rights.some(({ kind }) => kind && 'CanActAs' in kind && kind.CanActAs.value.party === operator)) return null;
  const readers = rights
    .flatMap(({ kind }) => (kind && 'CanReadAs' in kind ? [kind.CanReadAs.value.party] : []))
    .filter((reader) => reader !== operator);
  const [dvv] = readers;
  if (!dvv || readers.length !== 1)
    throw new HttpError(503, 'Expected one venue DVV in the operator service read rights');
  return dvv;
}

/**
 * Reads pools as the venue's DVV. Returns null if the service can't act as the party or the party has no
 * active delegation. An active delegation can still yield an empty list.
 */
export async function delegatedPools(party: string) {
  const dvv = await venueDvv(party);
  if (!dvv) return null;

  const templates = await packages();
  const contracts = (
    await operatorLedger.contracts(dvv, [templates.delegation, templates.pool, templates.config])
  ).filter((contract) => contract.value.dvv === dvv);
  const delegations = contracts.filter(
    (c) => c.templateId === templates.delegation.id && c.value.venueOperator === party,
  );
  if (!delegations.length) return null;
  const pools = new Map(contracts.filter((c) => c.templateId === templates.pool.id).map((c) => [c.contractId, c]));
  return contracts.flatMap((config) => {
    if (config.templateId !== templates.config.id || config.value.venueOperator !== party) return [];
    const poolId = requireText(config.value.poolCid);
    const pool = pools.get(poolId);
    if (!pool) return [];
    const instrumentId = (token: unknown) => requireText(requireObject(requireObject(token).instrument).id);
    const name = `${instrumentId(pool.value.baseToken)}/${instrumentId(pool.value.quoteToken)}`;
    return delegations.map(({ contractId: delegationCid }) => ({
      poolId,
      name,
      dvv,
      configCid: config.contractId,
      delegationCid,
    }));
  });
}

/** Looks up the pools an operator may approve. A null result means the operator cannot review applications. */
export type OperatorPools = (operator: Caller) => Promise<PoolSummary[] | null>;

/** Lists pools the operator can review, or null when the venue has not delegated to the service's operator party. */
export async function operatorPools(db: Db, caller: Caller): Promise<PoolSummary[] | null> {
  const party = await accountParty(db, caller.account.id);
  if (party === null || party !== (await operatorLedger.primaryParty())) throw new AccessDenied();
  return (await delegatedPools(party))?.map(({ poolId, name }) => ({ poolId, name })) ?? null;
}
