import type { PoolSummary } from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import { loadAccountParty } from '../iam/store.js';
import { ledgerApiUrl, operatorCredentials } from '../platform/config.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import { Ledger, listServiceUserRights, type Template } from '../canton/ledger.js';
import { loadPackages } from './packages.js';
import { requireObject, requireText } from '../canton/helpers.js';

/** The participant connection shared by operations that use the venue operator's service credentials. */
export const operatorLedger = new Ledger(ledgerApiUrl, operatorCredentials);

/** Other venues' contracts can be visible to the DVV. Only return its own contracts. */
export async function listVenueContracts(dvv: string, templates: readonly Template[]) {
  const contracts = await operatorLedger.listContracts(dvv, templates);
  return contracts.filter(({ value }) => value.dvv === dvv);
}

function createPoolSummary(poolId: string, pool: Record<string, unknown>, hasPoolAccess: boolean): PoolSummary {
  const parseInstrumentId = (token: unknown) => requireText(requireObject(requireObject(token).instrument).id);
  const baseSymbol = parseInstrumentId(pool.baseToken);
  const quoteSymbol = parseInstrumentId(pool.quoteToken);
  return { poolId, name: `${baseSymbol}/${quoteSymbol}`, baseSymbol, quoteSymbol, hasPoolAccess };
}

/** Selects the venue's unique synchronizer for registration and wallet proof. */
export async function loadVenueSynchronizer(party: string): Promise<string> {
  const synchronizers = await operatorLedger.api.listConnectedSynchronizers({ party });
  if (synchronizers.length !== 1) throw new HttpError(503, 'Expected exactly one venue synchronizer');
  return requireText(synchronizers[0]?.synchronizerId);
}

/** The venue DVV the operator service reads as, or null when the service cannot act as this operator party. */
export async function loadVenueDvv(operator: string): Promise<string | null> {
  const rights = await listServiceUserRights(operatorLedger);
  if (!rights.some(({ kind }) => kind && 'CanActAs' in kind && kind.CanActAs.value.party === operator)) return null;
  const readers = rights
    .flatMap(({ kind }) => (kind && 'CanReadAs' in kind ? [kind.CanReadAs.value.party] : []))
    .filter((reader) => reader !== operator);
  const [dvv] = readers;
  if (!dvv || readers.length !== 1)
    throw new HttpError(503, 'Expected one venue DVV in the operator service read rights');
  return dvv;
}

/** Reads the DVV's pool configurations and the pools delegated to the requesting operator in one snapshot. */
async function loadVenueCatalogue(party: string) {
  const dvv = await loadVenueDvv(party);
  if (!dvv) return null;

  const templates = await loadPackages();
  const contracts = await listVenueContracts(dvv, [templates.delegation, templates.pool, templates.config]);
  const delegations = contracts.filter(
    (c) => c.templateId === templates.delegation.id && c.value.venueOperator === party,
  );
  if (!delegations.length) return null;
  const pools = new Map(contracts.filter((c) => c.templateId === templates.pool.id).map((c) => [c.contractId, c]));
  const configs = contracts.filter((c) => c.templateId === templates.config.id);
  const delegated = configs.flatMap((config) => {
    if (config.value.venueOperator !== party) return [];
    const poolId = requireText(config.value.poolCid);
    const pool = pools.get(poolId);
    if (!pool) return [];
    return delegations.map(({ contractId: delegationCid }) => ({
      poolId,
      pool: pool.value,
      factories: config.value.factories,
      dvv,
      configCid: config.contractId,
      delegationCid,
    }));
  });
  return { delegated, configs };
}

/** Returns null if the service cannot act as the operator or the operator has no active delegation. */
export async function listDelegatedPools(party: string) {
  return (await loadVenueCatalogue(party))?.delegated ?? null;
}

/** Requires positive evidence in one DVV snapshot that an approved pool passed to the current operator. */
export async function isReviewTransferred(
  reviewer: string,
  successor: string,
  poolIds: readonly string[],
): Promise<boolean> {
  if (reviewer === successor) return false;
  const catalogue = await loadVenueCatalogue(successor);
  if (!catalogue) return false;
  return poolIds.some(
    (id) =>
      catalogue.delegated.filter((pool) => pool.poolId === id).length === 1 &&
      catalogue.configs.filter((config) => config.value.poolCid === id).length === 1,
  );
}

/** The pools an operator may approve. An operator the venue has not delegated to cannot review applications. */
export type OperatorPoolsResult = { outcome: 'delegated'; pools: PoolSummary[] } | { outcome: 'not-delegated' };

export type OperatorPools = (operator: Caller) => Promise<OperatorPoolsResult>;

/** Loads the pools the operator can review, if the venue has delegated to the service's operator party. */
export async function loadOperatorPools(db: Db, caller: Caller): Promise<OperatorPoolsResult> {
  const party = await loadAccountParty(db, caller.account.id);
  if (party === null || party !== (await operatorLedger.loadPrimaryParty())) throw new AccessDenied();
  const delegated = await listDelegatedPools(party);
  if (!delegated) return { outcome: 'not-delegated' };
  const pools = delegated.map(({ poolId, pool }) => createPoolSummary(poolId, pool, true));
  return { outcome: 'delegated', pools };
}

export type TraderPools = (trader: Caller) => Promise<PoolSummary[]>;

/** Reads the venue's pools and the trader's current grants from one DVV snapshot. */
export async function listTraderPools(db: Db, caller: Caller): Promise<PoolSummary[]> {
  const [traderParty, dvv, templates] = await Promise.all([
    loadAccountParty(db, caller.account.id),
    operatorLedger.loadPrimaryParty().then(loadVenueDvv),
    loadPackages(),
  ]);
  if (dvv === null) throw new HttpError(503, 'The venue service cannot act as its operator');

  const poolTemplates = traderParty === null ? [templates.pool] : [templates.pool, templates.access];
  const contracts = await listVenueContracts(dvv, poolTemplates);
  const grantedPoolIds = new Set(
    contracts
      .filter(({ templateId, value }) => templateId === templates.access.id && value.trader === traderParty)
      .map(({ value }) => requireText(value.poolCid)),
  );
  return contracts
    .filter(({ templateId }) => templateId === templates.pool.id)
    .map(({ contractId, value }) => createPoolSummary(contractId, value, grantedPoolIds.has(contractId)));
}
