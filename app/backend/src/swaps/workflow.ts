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
import type * as api from '@canton-dex/shared';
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
import { verifyTopologySignature } from '../onboarding/party-topology.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError, NotFound } from '../platform/errors.js';
import type { PoolQueries } from '../venue/workflow.js';
import { reconcileSwapRequests } from './discovery.js';
import * as store from './store.js';
import { loadSwapCommand, prepareSnapSwapSubmission, swapLedger } from './swap-ledger.js';

export type SwapServices = { readonly db: Db; readonly ledger: typeof swapLedger };

type DeadlineRange = Pick<api.SwapAuthorization, 'minDeadlineMs' | 'maxDeadlineMs'>;

function getDeadlineRange(ttlsMs: readonly number[]): DeadlineRange {
  const minDeadlineMs = signingWindowMs + ledgerTimeToleranceMs;
  const maxDeadlineMs = Math.min(...ttlsMs) - ledgerTimeToleranceMs;
  if (maxDeadlineMs < minDeadlineMs) throw new HttpError(409, 'The allocation factories leave no time to settle');
  return { minDeadlineMs, maxDeadlineMs };
}

/** Checks the trader's grant and reads the reserves from the same ledger snapshot. Swap terms stay on the client. */
export async function loadSwapSnapshot(
  { db, ledger }: SwapServices,
  trader: Caller,
  poolId: string,
): Promise<api.SwapSnapshot> {
  const party = await requireSigningParty(db, trader);
  const pool = await ledger.findRequestPool(party.partyId, poolId);
  if (!pool) throw new AccessDenied();
  const { minDeadlineMs, maxDeadlineMs } = getDeadlineRange(await ledger.listMaximumTtlsMs(pool));
  return {
    poolId,
    stateCid: pool.stateCid,
    disclosedState: toDisclosedContract(pool.state),
    baseReserve: pool.baseReserve,
    quoteReserve: pool.quoteReserve,
    baseDecimals: pool.baseDecimals,
    quoteDecimals: pool.quoteDecimals,
    feeBps: Number(requireText(pool.config.value.feeBps)),
    minDeadlineMs,
    maxDeadlineMs,
    reportedAtMs: Date.now(),
  };
}

async function requireSwapPool(db: Db, trader: Caller, poolId: string) {
  const party = await requireSigningParty(db, trader);
  const pool = await requestLedger.findRequestPool(party.partyId, poolId);
  if (!pool) throw new AccessDenied();
  return { party, pool };
}

function verifySwapGrant(pool: RequestPool, grantCid: string) {
  if (pool.grant.contractId !== grantCid) throw new HttpError(409, 'Pool access changed. Review the swap again.');
}

async function loadSwapSigningInputs(party: SigningParty, pool: RequestPool) {
  const { command, ttlsMs } = await loadSwapCommand(party, pool);
  return { poolId: pool.pool.contractId, command, ...getDeadlineRange(ttlsMs) };
}

export async function loadSwapAuthorization(db: Db, trader: Caller, poolId: string): Promise<api.SwapAuthorization> {
  const { party, pool } = await requireSwapPool(db, trader, poolId);
  const instruments = {
    base: { admin: pool.base.admin, id: pool.base.id },
    quote: { admin: pool.quote.admin, id: pool.quote.id },
  };
  return { ...(await loadSwapSigningInputs(party, pool)), wallet: party.wallet, instruments };
}

function requireSwapDeadline(deadline: string, range: DeadlineRange) {
  if (!isSwapDeadlineInRange(deadline, range)) throw new HttpError(409, swapDeadlineMessage);
}

function requireSwapHistory(db: Db, fresh = false) {
  return reconcileSwapRequests(db, fresh).catch((cause: unknown) => {
    throw new HttpError(503, 'The venue cannot verify the swap history', undefined, { cause });
  });
}

/** Reserves the request ID before a CIP-0103 wallet submits the swap, from the ledger end the venue has scanned. */
export async function claimSwapDispatch(db: Db, trader: Caller, requestId: string, dispatch: api.SwapDispatch) {
  const { poolId, grantCid, settlementDeadline } = dispatch;
  const { party, pool } = await requireSwapPool(db, trader, poolId);
  if (party.wallet !== 'cip103') throw new HttpError(409, 'Prepare this swap with the Snap wallet.');
  verifySwapGrant(pool, grantCid);
  const [ttlsMs, history] = await Promise.all([swapLedger.listMaximumTtlsMs(pool), requireSwapHistory(db, true)]);
  requireSwapDeadline(settlementDeadline, getDeadlineRange(ttlsMs));
  const { partyId, synchronizerId } = party;
  const intent = { partyId, synchronizerId, requestId, grantCid, settlementDeadline, beginOffset: history.endOffset };
  if (!(await store.insertSwapDispatch(db, intent)))
    throw new HttpError(409, 'This swap may already have been submitted. Check your wallet and swap activity.');
  return { requestId };
}

const createSwapIdConflict = () => new HttpError(409, 'This swap request ID is already in use');
const toStatus = (requestId: string, outcome: LiquidityRequestStatus['outcome']) => ({ requestId, outcome });

/** Prepares the reviewed swap for the Snap wallet once per request ID, or reports the pair Canton recorded for it. */
export async function prepareSnapSwap(
  db: Db,
  trader: Caller,
  requestId: string,
  { poolId, grantCid, terms }: api.SwapSnapPrepare,
): Promise<api.SnapSwapPreparation | LiquidityRequestStatus> {
  if (terms.requestId !== requestId)
    throw new HttpError(400, 'The swap terms carry a different request ID', 'INVALID_REQUEST');
  const { party, pool } = await requireSwapPool(db, trader, poolId);
  if (party.wallet !== 'snap') throw new AccessDenied();
  verifySwapGrant(pool, grantCid);
  const { partyId, synchronizerId } = party;
  const { settlementDeadline } = terms;
  const intent = { partyId, grantCid, requestId, synchronizerId, settlementDeadline };
  const confirmation = store.selectSwapConfirmation(db, intent, terms);
  const isConfirmed = async () => (await confirmation.executeTakeFirst())?.matches;
  // A lost insert means another preparation or an external pair now owns this request ID.
  for (;;) {
    const row = await store.selectSwapDispatch(db, intent).select('snap_preparation').executeTakeFirst();
    const preparation = row?.snap_preparation;
    if (row && (preparation?.poolId !== poolId || toSwapSettlementId(preparation.terms) !== toSwapSettlementId(terms)))
      throw createSwapIdConflict();
    if (row && preparation) {
      const status = await confirmSwapRequest(db, intent, row, terms);
      if (status.outcome !== 'pending' || isPreparationExpired(preparation.snap.expiresAt)) return status;
      requireSwapDeadline(settlementDeadline, preparation);
      return preparation;
    }
    if (await isConfirmed()) return toStatus(requestId, 'confirmed');
    const history = await requireSwapHistory(db, true);
    const committed = await confirmation.executeTakeFirst();
    if (committed?.matches) return toStatus(requestId, 'confirmed');
    if (committed) throw createSwapIdConflict();
    const signing = await loadSwapSigningInputs(party, pool);
    requireSwapDeadline(settlementDeadline, signing);
    const instrument = getSwapInputInstrument(pool, terms.direction);
    const holdings = await requestLedger.listTraderHoldings(trader, partyId);
    const inputHoldingCid = findHolding(holdings, partyId, instrument, terms.amountIn);
    if (!inputHoldingCid)
      throw new HttpError(409, `This swap needs one available holding of at least ${terms.amountIn} ${instrument.id}`);
    const exercise = createSwapExercise(signing.command, terms, inputHoldingCid);
    const snap = await prepareSnapSwapSubmission(trader, party, signing.command, exercise, terms);
    requireSwapDeadline(settlementDeadline, signing);
    if (isPreparationExpired(snap.expiresAt))
      throw new HttpError(409, 'The swap preparation expired. Review the swap again.');
    const prepared = { outcome: 'prepared' as const, ...signing, requestId, terms, inputHoldingCid, snap };
    if (await store.insertSwapDispatch(db, { ...intent, beginOffset: history.endOffset }, prepared)) return prepared;
    if (await store.selectSwapDispatch(db, intent).executeTakeFirst()) continue;
    if (await isConfirmed()) return toStatus(requestId, 'confirmed');
    throw createSwapIdConflict();
  }
}

/** Executes the Snap wallet's signature over the saved preparation, then reports what the ledger history shows. */
export async function submitSnapSwap(
  db: Db,
  trader: Caller,
  requestId: string,
  grantCid: string,
  { signature }: LiquidityRequestSubmission,
) {
  const intent = { partyId: await requireOwnerParty(db, trader), grantCid, requestId };
  const row = await store.selectSwapDispatch(db, intent).select('snap_preparation').executeTakeFirst();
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
  verifyTopologySignature({ publicKey: party.publicKey, multiHash: snap.hash }, signature);
  if (isPreparationExpired(snap.expiresAt)) return confirmSubmission();
  const failure = await requestLedger
    .executeRequest(trader, party, snap.preparedTransaction, signature)
    .catch((cause: unknown) => cause);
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

export async function reconcileSwapRequest(db: Db, trader: Caller, requestId: string, grantCid: string) {
  const intent = { partyId: await requireOwnerParty(db, trader), grantCid, requestId };
  return confirmSwapRequest(db, intent, await store.selectSwapDispatch(db, intent).executeTakeFirst());
}

/**
 * Confirmed once the history holds the pair. Expired only after the synchronizer passed the deadline and a complete scan
 * from the dispatch's offset found neither the pair nor an unresolved exercise that may be it.
 */
async function confirmSwapRequest(
  db: Db,
  intent: store.SwapIntentKey,
  dispatch: store.SwapDispatchRow | undefined,
  signingTerms?: api.SwapTerms,
): Promise<LiquidityRequestStatus> {
  const { requestId } = intent;
  const committed = store.selectSwapConfirmation(db, intent, signingTerms ?? dispatch?.snap_terms);
  if ((await committed.executeTakeFirst())?.matches) return toStatus(requestId, 'confirmed');
  if (!dispatch && !signingTerms) throw new NotFound();
  let expired = false;
  if (dispatch) {
    const { snap_expires_at, settlement_deadline_ms, synchronizer_id } = dispatch;
    const deadline = snap_expires_at ?? new Date(Number(settlement_deadline_ms) + ledgerTimeToleranceMs).toISOString();
    // Scan through the participant checkpoint before declaring the dispatch expired.
    expired =
      isPreparationExpired(deadline) &&
      (await requestLedger.isRecordTimePast(synchronizer_id, deadline).catch(() => false));
  }
  const history = await requireSwapHistory(db, expired);
  const beginOffset = Number(dispatch?.begin_offset);
  const covered =
    expired &&
    beginOffset >= history.prunedThrough &&
    !(await store.hasUnresolvedSwapAfter(db, history.dvv, intent, beginOffset));
  // Read after the unresolved check so a pair repaired atomically cannot disappear between these reads.
  const found = await committed.executeTakeFirst();
  if (found?.matches) return toStatus(requestId, 'confirmed');
  if (found && signingTerms) throw createSwapIdConflict();
  return toStatus(requestId, covered ? 'expired' : 'pending');
}

export async function listOwnSwapRequests(
  db: Db,
  trader: Caller,
  query: api.SwapListQuery,
): Promise<api.OwnSwapRequestPage> {
  const partyId = await loadAccountParty(db, trader.account.id);
  if (!partyId) return { items: [], nextCursor: null, reportedAtMs: Date.now(), requiresParty: true };
  return { ...(await store.loadSwapRequestPage(db, { partyId }, query)), reportedAtMs: Date.now() };
}

export async function listSwapRequests(
  { db, loadOperatorPools }: { db: Db } & Pick<PoolQueries, 'loadOperatorPools'>,
  operator: Caller,
  query: api.SwapListQuery,
): Promise<api.OperatorSwapRequestPage> {
  const result = await loadOperatorPools(operator);
  const pools = result.outcome === 'delegated' ? result.pools : [];
  return { ...(await store.loadSwapRequestPage(db, { pools }, query)), pools };
}
