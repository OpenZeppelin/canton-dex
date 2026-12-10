import {
  createSwapExercise,
  findHolding,
  getSwapInputInstrument,
  isPreparationExpired,
  isSwapDeadlineInRange,
  swapDeadlineMessage,
  toSwapSettlementId,
  type LiquidityRequestStatus,
  type LiquidityRequestSubmission,
} from '@canton-dex/shared';
import type {
  OperatorSwapRequestPage,
  SnapSwapPreparation,
  SwapAuthorization,
  SwapDispatch,
  SwapListQuery,
  SwapRecovery,
  SwapRecoveryQuery,
  SwapSnapshot,
  SwapSnapPrepare,
  SwapTerms,
} from '@canton-dex/shared';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import {
  getLedgerErrorStatus,
  ledgerTimeToleranceMs,
  parseCantonError,
  requireObject,
  requireText,
  signingWindowMs,
  toDisclosedContract,
} from '../canton/helpers.js';
import { findActiveContractEvent } from '../canton/ledger.js';
import type { Caller } from '../iam/authentication.js';
import { loadAccountParty } from '../iam/store.js';
import {
  createHoldingMissing,
  requestLedger,
  type RequestPool,
  type SigningParty,
} from '../liquidity-requests/request-ledger.js';
import { requireSigningParty } from '../liquidity-requests/workflow.js';
import { verifyPreparationSignature } from '../onboarding/party-topology.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError, NotFound } from '../platform/errors.js';
import { loadPackages } from '../venue/packages.js';
import { loadVenueDvv, operatorLedger } from '../venue/pools.js';
import type { PoolQueries } from '../venue/workflow.js';
import { reconcileSwapRequests } from './discovery.js';
import {
  findOwnSwapLeg,
  insertSwapDispatch,
  loadSwapRequestPage,
  selectSwapConfirmation,
  selectSwapDispatch,
  type SwapDispatchRow,
  type SwapIntentKey,
} from './store.js';

const registryRules = Type.Object({
  config: Type.Object({ maxTTL: Type.Object({ microseconds: Type.String({ pattern: '^[1-9][0-9]{0,18}$' }) }) }),
});

async function findRegistryContract(dvv: string, id: string, includeBlob: boolean) {
  return findActiveContractEvent(operatorLedger.api, id, dvv, includeBlob).catch((error: unknown) => {
    if (parseCantonError(error).code !== 'CONTRACT_EVENTS_NOT_FOUND') throw error;
    return undefined;
  });
}

async function loadSwapFactories(pool: RequestPool, includeBlob: boolean) {
  const factories = requireObject(pool.config.value.factories);
  const cids = [factories.base, factories.quote].map((leg) => requireText(requireObject(leg).allocationFactory));
  const entries = await Promise.all(
    [...new Set(cids)].map(async (id) => {
      const event = await findRegistryContract(pool.dvv, id, includeBlob);
      const rules = event?.createArgument;
      const ttlMs = Value.Check(registryRules, rules) ? Number(BigInt(rules.config.maxTTL.microseconds) / 1000n) : NaN;
      if (!event || !Number.isSafeInteger(ttlMs))
        throw new HttpError(409, 'The allocation factory has no usable maximum TTL');
      return { event, ttlMs };
    }),
  );
  const minDeadlineMs = signingWindowMs + ledgerTimeToleranceMs;
  const maxDeadlineMs = Math.min(...entries.map(({ ttlMs }) => ttlMs)) - ledgerTimeToleranceMs;
  if (maxDeadlineMs < minDeadlineMs) throw new HttpError(409, 'The allocation factories leave no time to settle');
  return { bounds: { minDeadlineMs, maxDeadlineMs }, events: entries.map(({ event }) => event) };
}

async function requireSwapPool(db: Db, trader: Caller, poolId: string) {
  const party = await requireSigningParty(db, trader);
  const pool = await requestLedger.findRequestPool(party.partyId, poolId);
  if (!pool) throw new AccessDenied();
  return { party, pool };
}

/** Checks the trader's grant and reads the reserves from the same ledger snapshot. Swap terms stay on the client. */
export async function loadSwapSnapshot(db: Db, trader: Caller, poolId: string): Promise<SwapSnapshot> {
  const { pool } = await requireSwapPool(db, trader, poolId);
  const { bounds } = await loadSwapFactories(pool, false);
  return {
    poolId,
    stateCid: pool.stateCid,
    disclosedState: toDisclosedContract(pool.state),
    baseReserve: pool.baseReserve,
    quoteReserve: pool.quoteReserve,
    baseDecimals: pool.baseDecimals,
    quoteDecimals: pool.quoteDecimals,
    feeBps: Number(requireText(pool.config.value.feeBps)),
    ...bounds,
  };
}

export async function loadSwapAuthorization(db: Db, trader: Caller, poolId: string): Promise<SwapAuthorization> {
  const { party, pool } = await requireSwapPool(db, trader, poolId);
  return {
    ...(await loadSwapSigningInputs(party, pool)),
    wallet: party.wallet,
    instruments: {
      base: { admin: pool.base.admin, id: pool.base.id },
      quote: { admin: pool.quote.admin, id: pool.quote.id },
    },
  };
}

async function loadSwapSigningInputs(party: SigningParty, pool: RequestPool) {
  const { bounds, events } = await loadSwapFactories(pool, true);
  const command = await requestLedger.loadRequestCommand(party, pool, events.map(toDisclosedContract));
  return { poolId: pool.pool.contractId, command, ...bounds };
}

function requireSwapDeadline(deadline: string, bounds: Pick<SwapAuthorization, 'minDeadlineMs' | 'maxDeadlineMs'>) {
  if (!isSwapDeadlineInRange(deadline, bounds)) throw new HttpError(409, swapDeadlineMessage);
}

function verifySwapGrant(pool: RequestPool, grantCid: string) {
  if (pool.grant.contractId !== grantCid) throw new HttpError(409, 'Pool access changed. Review the swap again.');
}

async function requireSwapHistory(db: Db) {
  await reconcileSwapRequests(db).catch((cause: unknown) => {
    throw new HttpError(503, 'The venue cannot verify the swap history', undefined, { cause });
  });
}

export async function claimSwapDispatch(db: Db, trader: Caller, requestId: string, dispatch: SwapDispatch) {
  const { poolId, grantCid, settlementDeadline } = dispatch;
  const { party, pool } = await requireSwapPool(db, trader, poolId);
  if (party.wallet !== 'cip103') throw new HttpError(409, 'Prepare this swap with the Snap wallet.');
  verifySwapGrant(pool, grantCid);
  const [{ bounds }] = await Promise.all([loadSwapFactories(pool, false), requireSwapHistory(db)]);
  requireSwapDeadline(settlementDeadline, bounds);
  const { partyId, synchronizerId } = party;
  const claimed = await insertSwapDispatch(db, { partyId, synchronizerId, requestId, grantCid, settlementDeadline });
  if (!claimed)
    throw new HttpError(409, 'This swap may already have been submitted. Check your wallet and swap activity.');
  return { requestId };
}

const createSwapIdConflict = () => new HttpError(409, 'This swap request ID is already in use');

export async function prepareSnapSwap(
  db: Db,
  trader: Caller,
  requestId: string,
  { poolId, grantCid, terms }: SwapSnapPrepare,
): Promise<SnapSwapPreparation | LiquidityRequestStatus> {
  if (terms.requestId !== requestId)
    throw new HttpError(400, 'The swap terms carry a different request ID', 'INVALID_REQUEST');
  const { party, pool } = await requireSwapPool(db, trader, poolId);
  if (party.wallet !== 'snap') throw new AccessDenied();
  verifySwapGrant(pool, grantCid);
  const { partyId, synchronizerId } = party;
  const { settlementDeadline } = terms;
  const intent = { partyId, grantCid, requestId, synchronizerId, settlementDeadline };
  // A lost insert means another preparation or an external pair now owns this request ID.
  for (;;) {
    const row = await selectSwapDispatch(db, intent).select('snap_preparation').executeTakeFirst();
    const preparation = row?.snap_preparation;
    if (row && (preparation?.poolId !== poolId || toSwapSettlementId(preparation.terms) !== toSwapSettlementId(terms)))
      throw createSwapIdConflict();
    const status = await confirmSwapRequest(db, intent, row, terms);
    if (status.outcome !== 'pending') return status;
    if (preparation) {
      if (isPreparationExpired(preparation.snap.expiresAt)) return status;
      requireSwapDeadline(settlementDeadline, preparation);
      return preparation;
    }
    const signing = await loadSwapSigningInputs(party, pool);
    requireSwapDeadline(settlementDeadline, signing);
    const candidates = await requestLedger.listTraderHoldings(trader, partyId);
    const instrument = getSwapInputInstrument(pool, terms.direction);
    const inputHoldingCid = findHolding(candidates, partyId, instrument, terms.amountIn);
    if (!inputHoldingCid) throw createHoldingMissing('swap', terms.amountIn, instrument.id);
    const exercise = createSwapExercise(signing.command, terms, inputHoldingCid);
    const snap = await requestLedger.prepareSnapRequest(trader, party, signing.command, exercise, terms);
    requireSwapDeadline(settlementDeadline, signing);
    if (isPreparationExpired(snap.expiresAt))
      throw new HttpError(409, 'The swap preparation expired. Review the swap again.');
    const prepared: SnapSwapPreparation = { outcome: 'prepared', ...signing, requestId, terms, inputHoldingCid, snap };
    if (await insertSwapDispatch(db, intent, prepared)) return prepared;
  }
}

export async function submitSnapSwap(
  db: Db,
  trader: Caller,
  requestId: string,
  grantCid: string,
  { signature }: LiquidityRequestSubmission,
) {
  const intent = { partyId: await requireOwnerParty(db, trader), grantCid, requestId };
  const row = await selectSwapDispatch(db, intent).select('snap_preparation').executeTakeFirst();
  if (!row) throw new NotFound();
  const preparation = row.snap_preparation;
  if (!preparation) throw new AccessDenied();
  const confirmSubmission = () => confirmSwapRequest(db, intent, row, preparation.terms);
  const prior = await confirmSubmission();
  if (prior.outcome !== 'pending' || isPreparationExpired(preparation.snap.expiresAt)) return prior;
  const { party, pool } = await requireSwapPool(db, trader, preparation.poolId);
  if (
    party.wallet !== 'snap' ||
    party.partyId !== intent.partyId ||
    party.synchronizerId !== preparation.command.synchronizerId ||
    pool.grant.contractId !== grantCid
  )
    throw new AccessDenied();
  const { snap } = preparation;
  verifyPreparationSignature(party.publicKey, snap.hash, signature);
  if (isPreparationExpired(snap.expiresAt)) return confirmSubmission();
  const failure = await requestLedger
    .executeRequest(trader, party, snap.preparedTransaction, signature)
    .catch((cause: unknown) => cause);
  const result = await confirmSubmission();
  if (result.outcome === 'pending' && getLedgerErrorStatus(failure) === 'INVALID_ARGUMENT')
    throw new HttpError(409, 'Canton rejected the signed swap. Review a new quote.', undefined, { cause: failure });
  return result;
}

async function requireOwnerParty(db: Db, trader: Caller) {
  const partyId = await loadAccountParty(db, trader.account.id);
  if (!partyId) throw new HttpError(409, 'Verify your party to see your swaps', 'PARTY_REQUIRED');
  return partyId;
}

export async function reconcileSwapRequest(
  db: Db,
  trader: Caller,
  requestId: string,
  grantCid: string,
): Promise<LiquidityRequestStatus> {
  const intent = { partyId: await requireOwnerParty(db, trader), grantCid, requestId };
  return confirmSwapRequest(db, intent, await selectSwapDispatch(db, intent).executeTakeFirst());
}

async function confirmSwapRequest(
  db: Db,
  intent: SwapIntentKey,
  dispatch: SwapDispatchRow | undefined,
  signingTerms?: SwapTerms,
): Promise<LiquidityRequestStatus> {
  const { requestId } = intent;
  const committed = selectSwapConfirmation(db, intent, signingTerms ?? dispatch?.snap_terms);
  if ((await committed.executeTakeFirst())?.matches) return { requestId, outcome: 'confirmed' };
  if (!dispatch && !signingTerms) throw new NotFound();
  let expired = false;
  if (dispatch) {
    const deadline =
      dispatch.snap_expires_at ??
      new Date(Number(dispatch.settlement_deadline_ms) + ledgerTimeToleranceMs).toISOString();
    // Scan through the participant checkpoint before declaring the dispatch expired.
    expired =
      isPreparationExpired(deadline) &&
      (await requestLedger.isRecordTimePast(dispatch.synchronizer_id, deadline).catch(() => false));
  }
  await requireSwapHistory(db);
  const found = await committed.executeTakeFirst();
  if (found?.matches) return { requestId, outcome: 'confirmed' };
  if (found && signingTerms) throw createSwapIdConflict();
  return { requestId, outcome: expired ? 'expired' : 'pending' };
}

export async function listOwnSwapRequests(db: Db, trader: Caller, query: SwapListQuery) {
  return loadSwapRequestPage(db, { partyId: await requireOwnerParty(db, trader) }, query);
}

export async function listSwapRequests(
  services: { db: Db } & Pick<PoolQueries, 'loadOperatorPools'>,
  operator: Caller,
  query: SwapListQuery,
): Promise<OperatorSwapRequestPage> {
  const result = await services.loadOperatorPools(operator);
  const pools = result.outcome === 'delegated' ? result.pools : [];
  return { ...(await loadSwapRequestPage(services.db, { pools }, query)), pools };
}

export async function requireOwnSwapLeg(db: Db, trader: Caller, query: SwapRecoveryQuery) {
  const partyId = await requireOwnerParty(db, trader);
  const historyFailure = await reconcileSwapRequests(db).catch((cause: unknown) => ({ cause }));
  const row = await findOwnSwapLeg(db, partyId, query);
  if (row) return { ...row, historyComplete: !historyFailure };
  if (historyFailure)
    throw new HttpError(503, 'Swap history unavailable. Cannot verify this allocation.', undefined, historyFailure);
  throw new HttpError(404, 'Swap allocation not found for this account');
}

export async function loadSwapRecovery(db: Db, trader: Caller, query: SwapRecoveryQuery): Promise<SwapRecovery> {
  return loadRecoveryAllocation(await requireOwnSwapLeg(db, trader, query), query);
}

export const createAllocationWithdrawnError = () => new HttpError(409, 'This allocation has already been withdrawn');

export async function loadRecoveryAllocation(
  row: Awaited<ReturnType<typeof requireOwnSwapLeg>>,
  query: SwapRecoveryQuery,
): Promise<SwapRecovery> {
  if (Date.parse(row.settlementDeadline) >= Date.now())
    throw new HttpError(409, 'You can withdraw this allocation after the settlement deadline');
  if (row.withdrawalUpdateId) throw createAllocationWithdrawnError();
  const [dvv, { allocation }] = await Promise.all([
    operatorLedger.loadPrimaryParty().then(loadVenueDvv),
    loadPackages(),
  ]);
  if (!dvv) throw new HttpError(503, 'The venue cannot read the allocation');
  const event = await findRegistryContract(dvv, row.cid, true);
  if (!event?.createdEventBlob) throw new HttpError(409, 'The allocation changed. Refresh swap activity.');
  return {
    ...query,
    synchronizerId: row.synchronizerId,
    allocationInterfaceId: allocation.id,
    disclosedContract: toDisclosedContract(event),
  };
}
