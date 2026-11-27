import type { PoolSummary } from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import { accountParty } from '../iam/store.js';
import { ledgerApiUrl, operatorCredentials } from '../platform/config.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import { Ledger, requireObject, requireText, serviceUserRights } from '../canton/ledger.js';
import { packages } from './packages.js';

/** The participant connection shared by operations that use the venue operator's service credentials. */
export const operatorLedger = new Ledger(ledgerApiUrl, operatorCredentials);

/** Selects the venue's unique synchronizer for registration and wallet proof. */
export async function venueSynchronizer(party: string): Promise<string> {
  const synchronizers = await operatorLedger.api.connectedSynchronizers({ party });
  if (synchronizers.length !== 1) throw new HttpError(503, 'Expected exactly one venue synchronizer');
  return requireText(synchronizers[0]?.synchronizerId);
}

/** Reads one DVV's active contracts using the current signer's service credentials. */
async function venueCatalogue(signer: string) {
  const rights = await serviceUserRights(operatorLedger);
  if (!rights.some(({ kind }) => kind && 'CanActAs' in kind && kind.CanActAs.value.party === signer)) return null;
  const readers = rights
    .flatMap(({ kind }) => (kind && 'CanReadAs' in kind ? [kind.CanReadAs.value.party] : []))
    .filter((reader) => reader !== signer);
  const [dvv] = readers;
  if (!dvv || readers.length !== 1)
    throw new HttpError(503, 'Expected one venue DVV in the operator service read rights');

  const templates = await packages();
  const contracts = (
    await operatorLedger.contracts(dvv, [templates.delegation, templates.pool, templates.config])
  ).filter((contract) => contract.value.dvv === dvv);
  return { contracts, dvv, templates };
}

function poolsForOperator(
  { contracts, dvv, templates }: NonNullable<Awaited<ReturnType<typeof venueCatalogue>>>,
  party: string,
) {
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

/** Returns null if the service cannot act as the operator or the operator has no active delegation. */
export async function delegatedPools(party: string) {
  const catalogue = await venueCatalogue(party);
  return catalogue && poolsForOperator(catalogue, party);
}

/** Requires positive evidence in one DVV snapshot that an approved pool passed to the current operator. */
export async function reviewTransferred(
  reviewer: string,
  successor: string,
  poolIds: readonly string[],
): Promise<boolean> {
  if (reviewer === successor) return false;
  const catalogue = await venueCatalogue(successor);
  if (!catalogue) return false;
  const current = poolsForOperator(catalogue, successor) ?? [];
  const configs = catalogue.contracts.filter((contract) => contract.templateId === catalogue.templates.config.id);
  return poolIds.some(
    (id) =>
      current.filter((pool) => pool.poolId === id).length === 1 &&
      configs.filter((config) => config.value.poolCid === id).length === 1,
  );
}

/** Looks up the pools an operator may approve. A null result means the operator cannot review applications. */
export type OperatorPools = (operator: Caller) => Promise<PoolSummary[] | null>;

/** Lists pools the operator can review, or null when the venue has not delegated to the service's operator party. */
export async function operatorPools(db: Db, caller: Caller): Promise<PoolSummary[] | null> {
  const party = await accountParty(db, caller.account.id);
  if (party === null || party !== (await operatorLedger.primaryParty())) throw new AccessDenied();
  return (await delegatedPools(party))?.map(({ poolId, name }) => ({ poolId, name })) ?? null;
}
