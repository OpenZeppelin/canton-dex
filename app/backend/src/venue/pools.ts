import {
  DAML_DECIMAL_PLACES,
  decimalToUnits,
  unitsToDecimal,
  type PoolReserves,
  type PoolSummary,
  type TokenPrecisions,
} from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import { findPartyReader } from '../iam/ledger-user.js';
import { loadAccountParty } from '../iam/store.js';
import { configuredSynchronizerId, ledgerApiUrl, operatorCredentials } from '../platform/config.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import {
  findActiveContractEvent,
  Ledger,
  listActiveContracts,
  listServiceUserRights,
  type Contract,
  type Template,
} from '../canton/ledger.js';
import { loadPackages } from './packages.js';
import { loadPausedPoolIds } from './store.js';
import {
  createCachedLoader,
  requireObject,
  requireText,
  toDisclosedContract,
  type JsonObject,
} from '../canton/helpers.js';

/** The participant connection shared by operations that use the venue operator's service credentials. */
export const operatorLedger = new Ledger(ledgerApiUrl, operatorCredentials);

type FactoryKind = 'allocationFactory' | 'settlementFactory';

/** The configuration's factory contract IDs for these pool tokens and kinds, in token order. */
export function getFactoryCids(
  settings: JsonObject,
  tokens: readonly ('base' | 'quote' | 'lp')[],
  factoryKinds: readonly FactoryKind[],
) {
  const factories = requireObject(settings.factories);
  return tokens.flatMap((token) => factoryKinds.map((kind) => requireText(requireObject(factories[token])[kind])));
}

/** Discloses token contracts the DVV sees, such as the configured factories and reserve holdings, once each. */
export async function listTokenDisclosures(dvv: string, contractIds: readonly string[], undisclosedMessage: string) {
  return Promise.all(
    [...new Set(contractIds)].map(async (id) => {
      const event = await findActiveContractEvent(operatorLedger.api, id, dvv, true);
      if (!event?.createdEventBlob) throw new HttpError(409, undisclosedMessage);
      return toDisclosedContract(event);
    }),
  );
}

/** Other venues' contracts can be visible to the DVV. Only return its own contracts. */
export async function listVenueContracts(dvv: string, templates: readonly Template[]) {
  const contracts = await operatorLedger.listContracts(dvv, templates);
  return contracts.filter(({ value }) => value.dvv === dvv);
}

const PRICE_UNIT = decimalToUnits('1');

function groupPoolStates(contracts: readonly Contract[], templateId: string) {
  return Map.groupBy(
    contracts.filter((contract) => contract.templateId === templateId),
    ({ value }) => requireText(value.poolCid),
  );
}

/** The pool's one current state. A pool with none, or with more than one, has no usable state. */
function findPoolState([state, ...duplicates]: readonly Contract[] = []): Contract | undefined {
  return duplicates.length ? undefined : state;
}

function calculateSpotPrice(state: Contract | undefined): string | null {
  if (!state) return null;
  const baseReserve = decimalToUnits(requireText(state.value.baseReserve));
  const quoteReserve = decimalToUnits(requireText(state.value.quoteReserve));
  if (baseReserve <= 0n || quoteReserve <= 0n) return null;
  // Retain ten significant digits for prices below 0.1.
  let scaledQuoteReserve = quoteReserve * PRICE_UNIT;
  let decimalPlaces = DAML_DECIMAL_PLACES;
  const minimumScaledQuoteReserve = baseReserve * (PRICE_UNIT / 10n);
  while (scaledQuoteReserve < minimumScaledQuoteReserve) {
    scaledQuoteReserve *= 10n;
    decimalPlaces++;
  }
  return unitsToDecimal((scaledQuoteReserve + baseReserve / 2n) / baseReserve, decimalPlaces);
}

/** The reserves and supplies as the ledger writes them, without trailing zeros. */
function parsePoolReserves(pool: Record<string, unknown>, state: Contract): PoolReserves {
  const parseAmount = (value: unknown) => unitsToDecimal(decimalToUnits(requireText(value)));
  return {
    baseReserve: parseAmount(state.value.baseReserve),
    quoteReserve: parseAmount(state.value.quoteReserve),
    lpTokenSupply: parseAmount(state.value.lpTokenSupply),
    lockedSupply: parseAmount(pool.lockedSupply),
  };
}

/** A pool token's precision. The ledger writes a Daml `Int` as text. */
export function parseTokenDecimals(token: unknown): number {
  const decimals = Number(requireText(requireObject(token).decimals));
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > DAML_DECIMAL_PLACES)
    throw new Error(`Expected a token precision of at most ${String(DAML_DECIMAL_PLACES)} in the contract payload`);
  return decimals;
}

/** The pool fee in basis points of a configuration or proposal. The ledger writes a Daml `Int` as text. */
export const parseFeeBps = (settings: JsonObject) => Number(requireText(settings.feeBps));

/** A pool's reserves, LP supplies and token precisions: what its settlement reads and changes. */
export type PoolLiquidity = PoolReserves & TokenPrecisions;

/** The pool's liquidity at its current state. */
export function parsePoolLiquidity(pool: Record<string, unknown>, state: Contract): PoolLiquidity {
  return {
    ...parsePoolReserves(pool, state),
    baseDecimals: parseTokenDecimals(pool.baseToken),
    quoteDecimals: parseTokenDecimals(pool.quoteToken),
  };
}

function toPoolSummary(
  poolId: string,
  pool: Record<string, unknown>,
  hasPoolAccess: boolean,
  states: readonly Contract[] | undefined,
  pausedPoolIds: ReadonlySet<string>,
): PoolSummary {
  const parseInstrument = (token: unknown) => requireObject(requireObject(token).instrument);
  const base = parseInstrument(pool.baseToken);
  const quote = parseInstrument(pool.quoteToken);
  const baseSymbol = requireText(base.id);
  const quoteSymbol = requireText(quote.id);
  const lpInstrument = parseInstrument(pool.lpToken);
  const state = findPoolState(states);
  return {
    poolId,
    name: `${baseSymbol}/${quoteSymbol}`,
    baseSymbol,
    quoteSymbol,
    baseAdmin: requireText(base.admin),
    quoteAdmin: requireText(quote.admin),
    baseDecimals: parseTokenDecimals(pool.baseToken),
    quoteDecimals: parseTokenDecimals(pool.quoteToken),
    hasPoolAccess,
    spotPrice: calculateSpotPrice(state),
    lpSymbol: requireText(lpInstrument.id),
    lpAdmin: requireText(lpInstrument.admin),
    reserves: state ? parsePoolReserves(pool, state) : null,
    paused: pausedPoolIds.has(poolId),
  };
}

/** The venue's one synchronizer: the configured one, or else the only one the operator's participant is connected to. */
export const loadSynchronizerId = createCachedLoader(async () => {
  if (configuredSynchronizerId) return configuredSynchronizerId;
  const synchronizers = await operatorLedger.api.listConnectedSynchronizers({
    party: await operatorLedger.loadPrimaryParty(),
  });
  if (synchronizers.length !== 1) throw new HttpError(503, 'Expected exactly one venue synchronizer');
  return requireText(synchronizers[0]?.synchronizerId);
});

/** The venue DVV the operator service reads as, with the service's rights, or null when it cannot act as the operator. */
async function findVenueDvvRights(operator: string) {
  const rights = await listServiceUserRights(operatorLedger);
  if (!rights.some(({ kind }) => kind && 'CanActAs' in kind && kind.CanActAs.value.party === operator)) return null;
  const readers = rights
    .flatMap(({ kind }) => (kind && 'CanReadAs' in kind ? [kind.CanReadAs.value.party] : []))
    .filter((reader) => reader !== operator);
  const [dvv] = readers;
  if (!dvv || readers.length !== 1)
    throw new HttpError(503, 'Expected one venue DVV in the operator service read rights');
  return { dvv, rights };
}

/** The venue DVV the operator service reads as, or null when the service cannot act as this operator party. */
export async function loadVenueDvv(operator: string): Promise<string | null> {
  return (await findVenueDvvRights(operator))?.dvv ?? null;
}

/**
 * The venue DVV for a command the operator service submits, or null as `loadVenueDvv`. A service that could also act
 * as the DVV could accept its own proposal, so it is refused.
 */
export async function loadSubmittingVenueDvv(operator: string): Promise<string | null> {
  const venue = await findVenueDvvRights(operator);
  if (!venue) return null;
  const { dvv, rights } = venue;
  if (
    rights.some(
      ({ kind }) => kind && ('CanActAsAnyParty' in kind || ('CanActAs' in kind && kind.CanActAs.value.party === dvv)),
    )
  )
    throw new AccessDenied();
  return dvv;
}

/** Reads the DVV's pool configurations and the pools delegated to the requesting operator in one snapshot. */
async function loadVenueCatalogue(party: string, { includePoolState = false } = {}) {
  const dvv = await loadVenueDvv(party);
  if (!dvv) return null;

  const templates = await loadPackages();
  const poolTemplates = [templates.delegation, templates.pool, templates.config];
  if (includePoolState) poolTemplates.push(templates.state);
  const contracts = await listVenueContracts(dvv, poolTemplates);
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
  const states = includePoolState ? groupPoolStates(contracts, templates.state.id) : undefined;
  return { delegated, configs, states };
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
  const party = await requireOperatorParty(db, caller);
  const [catalogue, pausedPoolIds] = await Promise.all([
    loadVenueCatalogue(party, { includePoolState: true }),
    loadPausedPoolIds(db),
  ]);
  if (!catalogue) return { outcome: 'not-delegated' };
  // The catalogue lists a pool once per delegation of the operator.
  const delegatedPools = new Map(catalogue.delegated.map(({ poolId, pool }) => [poolId, pool]));
  const pools = [...delegatedPools].map(([poolId, pool]) =>
    toPoolSummary(poolId, pool, true, catalogue.states?.get(poolId), pausedPoolIds),
  );
  return { outcome: 'delegated', pools };
}

export async function requireOperatorParty(db: Db, caller: Caller) {
  const party = await loadAccountParty(db, caller.account.id);
  if (party === null || party !== (await operatorLedger.loadPrimaryParty())) throw new AccessDenied();
  return party;
}

export async function listDvvPools(db: Db, dvv: string) {
  const { pool, state } = await loadPackages();
  const [contracts, paused] = await Promise.all([listVenueContracts(dvv, [pool, state]), loadPausedPoolIds(db)]);
  const states = groupPoolStates(contracts, state.id);
  return contracts
    .filter(({ templateId }) => templateId === pool.id)
    .map(({ contractId, value }) => toPoolSummary(contractId, value, false, states.get(contractId), paused));
}

export type TraderPools = (trader: Caller) => Promise<PoolSummary[]>;

/**
 * Reads the venue's pools as the DVV and the trader's current grants as the trader's party, with the trader's own
 * rights. Without those rights, as for a linked party whose CIP-0103 wallet has another Ledger API user, the grants
 * come from the DVV's snapshot of every trader's grants.
 */
export async function listTraderPools(db: Db, caller: Caller): Promise<PoolSummary[]> {
  const [traderParty, dvv, templates, pausedPoolIds] = await Promise.all([
    loadAccountParty(db, caller.account.id),
    operatorLedger.loadPrimaryParty().then(loadVenueDvv),
    loadPackages(),
    loadPausedPoolIds(db),
  ]);
  if (dvv === null) throw new HttpError(503, 'The venue service cannot act as its operator');

  const { pool, state, access } = templates;
  const reader = traderParty === null ? undefined : await findPartyReader(caller, traderParty);
  const [contracts, ownGrants] = await Promise.all([
    listVenueContracts(dvv, traderParty === null || reader ? [pool, state] : [pool, state, access]),
    reader && traderParty !== null
      ? // The trader's own client is built per request, so read the ledger end without creating its SDK.
        reader
          .get('/v2/state/ledger-end', { query: {} })
          .then(({ offset = 0 }) => listActiveContracts(reader, traderParty, [access], offset))
      : [],
  ]);
  const states = groupPoolStates(contracts, state.id);
  const grantedPoolIds = new Set(
    [...contracts, ...ownGrants]
      .filter(({ templateId, value }) => templateId === access.id && value.dvv === dvv && value.trader === traderParty)
      .map(({ value }) => requireText(value.poolCid)),
  );
  return contracts
    .filter(({ templateId }) => templateId === pool.id)
    .map(({ contractId, value }) =>
      toPoolSummary(contractId, value, grantedPoolIds.has(contractId), states.get(contractId), pausedPoolIds),
    );
}
