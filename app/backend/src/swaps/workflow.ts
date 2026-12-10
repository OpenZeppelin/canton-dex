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
  OwnSwapRequestPage,
  SnapSwapPreparation,
  SwapAuthorization,
  SwapDispatch,
  SwapListQuery,
  SwapSnapshot,
  SwapSnapPrepare,
  SwapTerms,
} from '@canton-dex/shared';
import {
  getLedgerErrorStatus,
  ledgerTimeToleranceMs,
  requireText,
  signingWindowMs,
  toDisclosedContract,
} from '../canton/helpers.js';
import type { Caller } from '../iam/authentication.js';
import { loadAccountParty } from '../iam/store.js';
import { requestLedger, type RequestPool, type SigningParty } from '../liquidity-requests/request-ledger.js';
import { requireSigningParty } from '../liquidity-requests/workflow.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError, NotFound } from '../platform/errors.js';
import type { PoolQueries } from '../venue/workflow.js';
import { reconcileSwapRequests } from './discovery.js';
import {
  hasUnresolvedSwapAfter,
  insertSwapDispatch,
  loadSwapRequestPage,
  selectSwapConfirmation,
  selectSwapDispatch,
  type SwapDispatchRow,
  type SwapIntentKey,
} from './store.js';
import {
  createSwapCommand,
  executeSwapSubmission,
  listSwapFactories,
  prepareSwapSubmission,
  swapLedger,
} from './swap-ledger.js';
import { verifySwapSignature } from './verify-swap-signature.js';

export type SwapServices = { readonly db: Db; readonly ledger: typeof swapLedger };

function getSwapDeadlineBounds(ttlsMs: readonly number[]) {
  const minDeadlineMs = signingWindowMs + ledgerTimeToleranceMs;
  const maxDeadlineMs = Math.min(...ttlsMs) - ledgerTimeToleranceMs;
  if (maxDeadlineMs < minDeadlineMs) throw new HttpError(409, 'The allocation factories leave no time to settle');
  return { minDeadlineMs, maxDeadlineMs };
}

async function requireSwapPool(
  db: Db,
  trader: Caller,
  poolId: string,
  findRequestPool = requestLedger.findRequestPool,
) {
  const party = await requireSigningParty(db, trader);
  const pool = await findRequestPool(party.partyId, poolId);
  if (!pool) throw new AccessDenied();
  return { party, pool };
}

/** Checks the trader's grant and reads the reserves from the same ledger snapshot. Swap terms stay on the client. */
export async function loadSwapSnapshot(
  { db, ledger }: SwapServices,
  trader: Caller,
  poolId: string,
): Promise<SwapSnapshot> {
  const { pool } = await requireSwapPool(db, trader, poolId, ledger.findRequestPool);
  const bounds = getSwapDeadlineBounds(await ledger.listMaximumTtlsMs(pool));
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
    reportedAtMs: Date.now(),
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
  const factories = await listSwapFactories(pool, true);
  const bounds = getSwapDeadlineBounds(factories.map(({ ttlMs }) => ttlMs));
  const command = createSwapCommand(
    party,
    pool,
    factories.map(({ event }) => toDisclosedContract(event)),
  );
  return { poolId: pool.pool.contractId, command, ...bounds };
}

function requireSwapDeadline(deadline: string, bounds: Pick<SwapAuthorization, 'minDeadlineMs' | 'maxDeadlineMs'>) {
  if (!isSwapDeadlineInRange(deadline, bounds)) throw new HttpError(409, swapDeadlineMessage);
}

function verifySwapGrant(pool: RequestPool, grantCid: string) {
  if (pool.grant.contractId !== grantCid) throw new HttpError(409, 'Pool access changed. Review the swap again.');
}

async function requireSwapHistory(db: Db, fresh = false) {
  return reconcileSwapRequests(db, fresh).catch((cause: unknown) => {
    throw new HttpError(503, 'The venue cannot verify the swap history', undefined, { cause });
  });
}

export async function claimSwapDispatch(db: Db, trader: Caller, requestId: string, dispatch: SwapDispatch) {
  const { poolId, grantCid, settlementDeadline } = dispatch;
  const { party, pool } = await requireSwapPool(db, trader, poolId);
  if (party.wallet !== 'cip103') throw new HttpError(409, 'Prepare this swap with the Snap wallet.');
  verifySwapGrant(pool, grantCid);
  const [ttlsMs, history] = await Promise.all([swapLedger.listMaximumTtlsMs(pool), requireSwapHistory(db, true)]);
  requireSwapDeadline(settlementDeadline, getSwapDeadlineBounds(ttlsMs));
  const { partyId, synchronizerId } = party;
  const claimed = await insertSwapDispatch(db, {
    partyId,
    synchronizerId,
    requestId,
    grantCid,
    settlementDeadline,
    beginOffset: history.endOffset,
  });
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
    if (row && preparation) {
      const status = await confirmSwapRequest(db, intent, row, terms);
      if (status.outcome !== 'pending') return status;
      if (isPreparationExpired(preparation.snap.expiresAt)) return status;
      requireSwapDeadline(settlementDeadline, preparation);
      return preparation;
    }
    const confirmation = selectSwapConfirmation(db, intent, terms);
    if ((await confirmation.executeTakeFirst())?.matches) return { requestId, outcome: 'confirmed' };
    const history = await requireSwapHistory(db, true);
    const committed = await confirmation.executeTakeFirst();
    if (committed?.matches) return { requestId, outcome: 'confirmed' };
    if (committed) throw createSwapIdConflict();
    const signing = await loadSwapSigningInputs(party, pool);
    requireSwapDeadline(settlementDeadline, signing);
    const candidates = await requestLedger.listTraderHoldings(trader, partyId);
    const instrument = getSwapInputInstrument(pool, terms.direction);
    const inputHoldingCid = findHolding(candidates, partyId, instrument, terms.amountIn);
    if (!inputHoldingCid)
      throw new HttpError(409, `This swap needs one available holding of at least ${terms.amountIn} ${instrument.id}`);
    const exercise = createSwapExercise(signing.command, terms, inputHoldingCid);
    const snap = await prepareSwapSubmission(trader, party, signing.command, exercise, terms);
    requireSwapDeadline(settlementDeadline, signing);
    if (isPreparationExpired(snap.expiresAt))
      throw new HttpError(409, 'The swap preparation expired. Review the swap again.');
    const prepared: SnapSwapPreparation = { outcome: 'prepared', ...signing, requestId, terms, inputHoldingCid, snap };
    if (await insertSwapDispatch(db, { ...intent, beginOffset: history.endOffset }, prepared)) return prepared;
    if (await selectSwapDispatch(db, intent).executeTakeFirst()) continue;
    if ((await confirmation.executeTakeFirst())?.matches) return { requestId, outcome: 'confirmed' };
    throw createSwapIdConflict();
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
  verifySwapSignature(party.publicKey, snap.hash, signature);
  if (isPreparationExpired(snap.expiresAt)) return confirmSubmission();
  const failure = await executeSwapSubmission(trader, party, snap.preparedTransaction, signature).catch(
    (cause: unknown) => cause,
  );
  const result = await confirmSubmission();
  if (result.outcome === 'pending' && getLedgerErrorStatus(failure) === 'INVALID_ARGUMENT')
    throw new HttpError(409, 'Canton rejected the signed swap. Review a new quote.', undefined, { cause: failure });
  return result;
}

export async function requireOwnerParty(db: Db, trader: Caller) {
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
  const history = await requireSwapHistory(db, expired);
  const beginOffset = Number(dispatch?.begin_offset);
  const covered =
    expired &&
    beginOffset >= history.prunedThrough &&
    !(await hasUnresolvedSwapAfter(db, history.dvv, intent, beginOffset));
  // Read after the unresolved check so a pair repaired atomically cannot disappear between these reads.
  const found = await committed.executeTakeFirst();
  if (found?.matches) return { requestId, outcome: 'confirmed' };
  if (found && signingTerms) throw createSwapIdConflict();
  return { requestId, outcome: covered ? 'expired' : 'pending' };
}

export async function listOwnSwapRequests(db: Db, trader: Caller, query: SwapListQuery): Promise<OwnSwapRequestPage> {
  const partyId = await loadAccountParty(db, trader.account.id);
  if (!partyId) return { items: [], nextCursor: null, reportedAtMs: Date.now(), requiresParty: true };
  const page = await loadSwapRequestPage(db, { partyId }, query);
  return { ...page, reportedAtMs: Date.now() };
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
