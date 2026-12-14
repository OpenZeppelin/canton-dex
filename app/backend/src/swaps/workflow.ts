import * as api from '@canton-dex/shared';
import { ledgerTimeToleranceMs, requireText, toDisclosedContract } from '../canton/helpers.js';
import type { Caller } from '../iam/authentication.js';
import { loadAccountParty } from '../iam/store.js';
import { requestLedger, type RequestPool, type SigningParty } from '../liquidity-requests/request-ledger.js';
import { requireRunningPool, requireSigningParty } from '../liquidity-requests/workflow.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError, NotFound } from '../platform/errors.js';
import type { PoolQueries } from '../venue/workflow.js';
import { reconcileSwapRequests } from './discovery.js';
import * as store from './store.js';
import * as ledger from './swap-ledger.js';

type DeadlineRange = Pick<api.SwapAuthorization, 'minDeadlineMs' | 'maxDeadlineMs'>;

/** Checks the trader's grant and reads the reserves from the same ledger snapshot. Swap terms stay on the client. */
export async function loadSwapSnapshot(db: Db, trader: Caller, poolId: string): Promise<api.SwapSnapshot> {
  const { pool } = await requirePoolForNewSwap(db, trader, poolId);
  return {
    poolId,
    stateCid: pool.stateCid,
    disclosedState: toDisclosedContract(pool.state),
    baseReserve: pool.baseReserve,
    quoteReserve: pool.quoteReserve,
    baseDecimals: pool.baseDecimals,
    quoteDecimals: pool.quoteDecimals,
    feeBps: Number(requireText(pool.config.value.feeBps)),
    ...(await ledger.loadSwapDeadlineRange(pool)),
    reportedAtMs: Date.now(),
  };
}

async function requireSwapPool(db: Db, trader: Caller, poolId: string) {
  const party = await requireSigningParty(db, trader);
  const pool = await requestLedger.findRequestPool(party.partyId, poolId);
  if (!pool) throw new AccessDenied();
  return { party, pool };
}

async function requirePoolForNewSwap(db: Db, trader: Caller, poolId: string) {
  const access = await requireSwapPool(db, trader, poolId);
  await requireRunningPool(db, 'swap', poolId);
  return access;
}

function getSwapIntent(party: SigningParty, pool: RequestPool, grantCid: string, terms: api.LiquidityRequestTerms) {
  if (pool.grant.contractId !== grantCid) throw new HttpError(409, 'Pool access changed. Review the swap again.');
  return { partyId: party.partyId, grantCid, requestId: terms.requestId };
}

export async function loadSwapAuthorization(db: Db, trader: Caller, poolId: string): Promise<api.SwapAuthorization> {
  const { party, pool } = await requirePoolForNewSwap(db, trader, poolId);
  const instruments = {
    base: { admin: pool.base.admin, id: pool.base.id },
    quote: { admin: pool.quote.admin, id: pool.quote.id },
  };
  return { ...(await ledger.loadSwapSigningInputs(party, pool)), wallet: party.wallet, instruments };
}

function requireSwapDeadline(deadline: string, range: DeadlineRange) {
  if (!api.isSwapDeadlineInRange(deadline, range)) throw new HttpError(409, api.swapDeadlineMessage);
}

function requireSwapHistory(db: Db, fresh = false) {
  return reconcileSwapRequests(db, fresh).catch((cause: unknown) => {
    throw new HttpError(503, 'The venue cannot verify the swap history', undefined, { cause });
  });
}

const createSwapIdConflict = () => new HttpError(409, 'This swap request ID is already in use');

/** Prepares the reviewed swap for the Snap wallet once per request ID, or reports the pair Canton recorded for it. */
export async function prepareSnapSwap(
  db: Db,
  trader: Caller,
  requestId: string,
  { poolId, grantCid, terms }: api.SwapSnapPrepare,
): Promise<api.SnapSwapPreparation | api.SwapRequestStatus> {
  if (terms.requestId !== requestId)
    throw new HttpError(400, 'The swap terms carry a different request ID', 'INVALID_REQUEST');
  const { party, pool } = await requireSwapPool(db, trader, poolId);
  if (party.wallet !== 'snap') throw new AccessDenied();
  const { settlementDeadline } = terms;
  const intent = getSwapIntent(party, pool, grantCid, terms);
  const find = () => store.findSwapPreparation(db, intent);
  let saved = await find();
  if (!saved) {
    const status = await inspectSwap(db, intent, { review: terms });
    if (status.outcome !== 'pending') return status;
    await requireRunningPool(db, 'swap', poolId);
    const signing = await ledger.loadSwapSigningInputs(party, pool);
    requireSwapDeadline(settlementDeadline, signing);
    const { inputHoldingCid, snap } = await ledger.prepareSwap(trader, signing.command, pool, terms);
    requireSwapDeadline(settlementDeadline, signing);
    if (api.isPreparationExpired(snap.expiresAt))
      throw new HttpError(409, 'The swap preparation expired. Review the swap again.');
    const prepared = { outcome: 'prepared' as const, ...signing, requestId, terms, inputHoldingCid, snap };
    if (await store.insertSwapPreparation(db, intent, prepared)) return prepared;
    // A concurrent preparation or an external swap won the race while Canton prepared the transaction.
    saved = await find();
    if (!saved && (await store.loadSwapEvidence(db, intent, terms)).pair === 'matching')
      return { requestId, outcome: 'confirmed' };
  }
  if (
    !saved ||
    saved.preparation.poolId !== poolId ||
    api.toSwapSettlementId(saved.preparation.terms) !== api.toSwapSettlementId(terms)
  )
    throw createSwapIdConflict();
  const { preparation } = saved;
  const status = await inspectSwap(db, intent, { prepared: saved, review: terms });
  if (status.outcome !== 'pending' || api.isPreparationExpired(preparation.snap.expiresAt)) return status;
  requireSwapDeadline(settlementDeadline, preparation);
  return preparation;
}

/** Executes the Snap wallet's signature over the saved preparation, then reports what the ledger history shows. */
export async function submitSnapSwap(
  db: Db,
  trader: Caller,
  requestId: string,
  grantCid: string,
  { signature }: api.LiquidityRequestSubmission,
) {
  const intent = { partyId: await requireOwnerParty(db, trader), grantCid, requestId };
  const row = await store.findSwapPreparation(db, intent);
  if (!row) throw new NotFound();
  const { preparation } = row;
  const confirmSubmission = () => inspectSwap(db, intent, { prepared: row, review: preparation.terms });
  const prior = await confirmSubmission();
  if (prior.outcome !== 'pending' || api.isPreparationExpired(preparation.snap.expiresAt)) return prior;
  const { party, pool } = await requireSwapPool(db, trader, preparation.poolId);
  if (party.wallet !== 'snap' || party.partyId !== intent.partyId || pool.grant.contractId !== grantCid)
    throw new AccessDenied();
  const { snap } = preparation;
  ledger.verifySwapSignature(party.publicKey, snap.hash, signature);
  if (api.isPreparationExpired(snap.expiresAt)) return confirmSubmission();
  const rejection = await ledger.executeSignedSwap(trader, party, snap, signature);
  const result = await confirmSubmission();
  if (result.outcome === 'pending' && rejection)
    throw new HttpError(409, 'Canton rejected the signed swap. Review a new quote.', undefined, rejection);
  return result;
}

export async function requireOwnerParty(db: Db, trader: Caller) {
  const partyId = await loadAccountParty(db, trader.account.id);
  if (!partyId) throw new HttpError(409, 'Verify your party to see your swaps', 'PARTY_REQUIRED');
  return partyId;
}

/**
 * The status of the trader's swap. A Snap swap expires with its preparation. A CIP-0103 wallet submits without the
 * venue, so its trader passes the settlement deadline, which only affects what that trader sees.
 */
export async function reconcileSwapRequest(
  db: Db,
  trader: Caller,
  requestId: string,
  { grantCid, settlementDeadline }: api.SwapStatusQuery,
) {
  const intent = { partyId: await requireOwnerParty(db, trader), grantCid, requestId };
  const prepared = await store.findSwapPreparationStatus(db, intent);
  if (!prepared && settlementDeadline === undefined) throw new NotFound();
  return inspectSwap(db, intent, { prepared, settlementDeadline });
}

/** A local timeout is insufficient until the synchronizer has also passed the deadline. */
async function isPastDeadline(deadline: string) {
  return api.isPreparationExpired(deadline) && (await ledger.isSwapRecordTimePast(deadline));
}

/** Expiry needs the synchronizer past the deadline and a scan that started after it, which found no pair. */
async function inspectSwap(
  db: Db,
  intent: store.SwapIntentKey,
  {
    prepared,
    review,
    settlementDeadline,
  }: {
    prepared?: store.SwapPreparationRow | undefined;
    review?: api.SwapTerms;
    settlementDeadline?: string | undefined;
  },
): Promise<api.SwapRequestStatus> {
  const { requestId } = intent;
  const terms = review ?? prepared?.terms;
  const confirmed = { requestId, outcome: 'confirmed' } as const;
  if ((await store.loadSwapEvidence(db, intent, terms)).pair === 'matching') return confirmed;
  const deadline =
    prepared?.expiresAt ??
    (settlementDeadline && new Date(Date.parse(settlementDeadline) + ledgerTimeToleranceMs).toISOString());
  const expired = deadline !== undefined && (await isPastDeadline(deadline));
  await requireSwapHistory(db, !prepared || expired);
  const { pair } = await store.loadSwapEvidence(db, intent, terms);
  if (pair === 'matching') return confirmed;
  if (pair === 'different' && review) throw createSwapIdConflict();
  return { requestId, outcome: expired ? 'expired' : 'pending' };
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
