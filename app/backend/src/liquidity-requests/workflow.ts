import {
  isPreparationExpired,
  LIQUIDITY_SETTLEMENT_WINDOW_MS,
  type CancelReason,
  type LiquidityRequestKind,
  type SettlementId,
  type ProblemCode,
  type LiquidityRequestListQuery,
  type LiquidityRequestSummary,
  type LiquidityRequestStatus,
  type LiquidityRequestSubmission,
  type LiquidityPreparation,
  type PoolSummary,
  type SnapPreparation,
} from '@canton-dex/shared';
import { ledgerTimeToleranceMs, signingWindowMs, toLedgerRejection } from '../canton/helpers.js';
import type { Caller } from '../iam/authentication.js';
import { verifySignedHash } from '../onboarding/party-topology.js';
import { getPartyPath, getVerifiedPartyId, selectOwnOnboarding } from '../onboarding/store.js';
import { requireApproval } from '../onboarding/workflow.js';
import type { Db, RecordedLiquidityRequest, SettlementKind, StoredRequestPreparation } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import { loadPausedPoolIds } from '../venue/store.js';
import { getDelegatedPools, type PoolQueries, type VenueServices } from '../venue/workflow.js';
import type { RequestPool, SigningParty } from './request-ledger.js';
import {
  clearRecordCheckFailures,
  findRequestPreparation,
  isFundReturnGivenUp,
  loadRequestResult,
  markRequestExpired,
  saveFundReturnFailure,
  saveFundsReturned,
  saveRecordCheckFailure,
  saveRecordedRequest,
  takeUnrecordedRequests,
  takeUnreturnedRequests,
  toCancelReason,
  type KindSettlementRequest,
  type RequestPageResult,
} from './store.js';

/** The trader's verified party and how it signs: with the registered Snap key, or through its CIP-0103 wallet. */
export async function requireSigningParty(db: Db, trader: Caller): Promise<SigningParty> {
  const row = await selectOwnOnboarding(db, trader.account.id).executeTakeFirst();
  if (row) requireApproval(row);
  const partyId = row && getVerifiedPartyId(row);
  if (row && partyId) {
    const path = getPartyPath(row);
    if (path === 'registered' && row.topology) return { wallet: 'snap', ...row.topology };
    if (path === 'linked' && row.party_challenge) return { wallet: 'cip103', partyId };
  }
  throw new HttpError(409, 'Verify your party before you trade in a pool', 'PARTY_REQUIRED');
}

/**
 * The last record time at which the request can still commit. A signed Snap transaction expires at its maximum record
 * time. A CIP-0103 wallet submits its own transaction, which the choice accepts only before the settlement deadline in
 * ledger time, and Canton records it within the tolerance of that ledger time.
 */
export function getSubmissionDeadline(
  preparation: { quote: { settlementDeadline: string } } & (
    | { wallet: 'snap'; snap: SnapPreparation }
    | { wallet: 'cip103' }
  ),
): string {
  if (preparation.wallet === 'snap') return preparation.snap.expiresAt;
  return getCip103SubmissionDeadline(preparation.quote.settlementDeadline);
}

/** The last record time of a transaction a CIP-0103 wallet submits before the settlement deadline in ledger time. */
export const getCip103SubmissionDeadline = (settlementDeadline: string) =>
  new Date(Date.parse(settlementDeadline) + ledgerTimeToleranceMs).toISOString();

/** The page, or a 400 for a cursor that names no request the list shows. */
export function requireRequestPage<T>(page: RequestPageResult<T>) {
  if (page.outcome === 'invalid-cursor') throw new HttpError(400, 'Invalid request cursor', 'INVALID_REQUEST');
  return { items: page.items, nextCursor: page.nextCursor };
}

/** One page of requests in the operator's delegated pools, newest first, with those pools. */
export async function listOperatorRequests<T>(
  { loadOperatorPools }: Pick<PoolQueries, 'loadOperatorPools'>,
  operator: Caller,
  loadPage: (pools: readonly PoolSummary[]) => Promise<RequestPageResult<T>>,
): Promise<{ items: T[]; nextCursor: string | null; pools: PoolSummary[] }> {
  const pools = getDelegatedPools(await loadOperatorPools(operator));
  return { ...requireRequestPage(await loadPage(pools)), pools };
}

/** A local timeout is insufficient until a synchronizer checkpoint is also past the deadline. */
export async function isPastDeadline(
  deadline: string,
  ledger: { isRecordTimePast(deadline: string): Promise<boolean> },
): Promise<boolean> {
  return isPreparationExpired(deadline) && (await ledger.isRecordTimePast(deadline));
}

/** What every kind's quote carries: the trader's input and the deadline the terms sign. */
export type RequestQuote = { input: { poolId: string }; settlementDeadline: string };

/** A prepared liquidity request of either kind, as the shared workflow stores and reconciles it. */
export type PreparedRequest<Q> = LiquidityPreparation<Q, object, object>;

interface StoredRequestRow<P, K extends LiquidityRequestKind> {
  traderAccountId: string;
  stored: StoredRequestPreparation<P, K>;
  recorded: boolean;
}

/** What one kind of liquidity request gives the shared workflow: its quote, preparation, ledger and store. */
export interface RequestServices<
  Q extends RequestQuote,
  P extends PreparedRequest<Q>,
  K extends LiquidityRequestKind = LiquidityRequestKind,
> {
  kind: K;
  db: Db;
  requireQuote(
    trader: Caller,
    input: Q['input'],
    deadline: string,
  ): Promise<{ party: SigningParty; pool: RequestPool; quote: Q }>;
  isSameQuote(left: Q, right: Q): boolean;
  /** The preparation for the trader's wallet and the settlement ID of its terms. */
  prepare(
    trader: Caller,
    party: SigningParty,
    pool: RequestPool,
    requestId: string,
    quote: Q,
  ): Promise<{ preparation: P; settlementId: SettlementId<K> }>;
  loadLedgerEnd(): Promise<number>;
  execute(
    trader: Caller,
    party: Extract<SigningParty, { wallet: 'snap' }>,
    prepared: string,
    signature: string,
  ): Promise<void>;
  findAllocations(stored: StoredRequestPreparation<P, K>): Promise<RecordedLiquidityRequest | undefined>;
  isRecordTimePast(deadline: string): Promise<boolean>;
  findPreparation(requestId: string): Promise<StoredRequestRow<P, K> | undefined>;
  savePreparation(
    traderAccountId: string,
    stored: StoredRequestPreparation<P, K>,
  ): Promise<StoredRequestRow<P, K> | undefined>;
  saveRecordedRequest(requestId: string, recorded: RecordedLiquidityRequest): Promise<void>;
  /** Takes the unrecorded requests whose check is due, with their failed checks, and postpones their next check. */
  takeUnrecordedRequests(
    limit: number,
    retryDelayMs: number,
  ): Promise<{ stored: StoredRequestPreparation<P, K>; failures: number }[]>;
}

/** The store bindings of the kind that every kind's services share. */
export const createRequestStore = <K extends LiquidityRequestKind>(db: Db, kind: K) => ({
  kind,
  db,
  findPreparation: (requestId: string) => findRequestPreparation(db, kind, requestId),
  saveRecordedRequest: (requestId: string, recorded: RecordedLiquidityRequest) =>
    saveRecordedRequest(db, kind, requestId, recorded),
  takeUnrecordedRequests: (limit: number, retryDelayMs: number) =>
    takeUnrecordedRequests(db, kind, limit, retryDelayMs),
});

/** The codes after which a trader must review a new quote of the kind. */
const REQUEST_PROBLEM_CODES = {
  deposit: { quoteChanged: 'DEPOSIT_QUOTE_CHANGED', rejected: 'DEPOSIT_REJECTED' },
  withdrawal: { quoteChanged: 'WITHDRAWAL_QUOTE_CHANGED', rejected: 'WITHDRAWAL_REJECTED' },
} as const satisfies Record<LiquidityRequestKind, Record<string, ProblemCode>>;

export const createRequestConflict = (kind: SettlementKind) =>
  new HttpError(409, `This ${kind} request ID is already in use`, 'REQUEST_ID_IN_USE');
const createQuoteChanged = (kind: LiquidityRequestKind) =>
  new HttpError(
    409,
    `The ${kind} quote changed or expired. Review a new quote.`,
    REQUEST_PROBLEM_CODES[kind].quoteChanged,
  );
/** The pool's reserves or token precision cannot back a quote of the kind. */
export const createPoolCannotQuote = (kind: LiquidityRequestKind) =>
  new HttpError(409, `The pool cannot quote a ${kind} with its current reserves or token precision`);

/**
 * A paused pool gives no quote and no first preparation. A request prepared before the pause still reaches the ledger,
 * as a CIP-0103 wallet submits it without the backend, and waits there until the pool resumes.
 */
export async function requireRunningPool(db: Db, kind: SettlementKind, poolId: string): Promise<void> {
  if ((await loadPausedPoolIds(db)).has(poolId))
    throw new HttpError(409, `The operator paused this pool: new ${kind} requests open once it resumes`, 'POOL_PAUSED');
}

/** Quotes a new request of the kind, settleable for the settlement window from now. */
async function quoteRequest<Q extends RequestQuote, P extends PreparedRequest<Q>>(
  services: RequestServices<Q, P>,
  trader: Caller,
  input: Q['input'],
): Promise<Q> {
  await requireRunningPool(services.db, services.kind, input.poolId);
  const deadline = new Date(Date.now() + LIQUIDITY_SETTLEMENT_WINDOW_MS).toISOString();
  return (await services.requireQuote(trader, input, deadline)).quote;
}

/**
 * Prepares the reviewed quote for the trader's wallet once per request ID: the first preparation is stored and every
 * retry gets it back, or the request's status once Canton has recorded it or it can no longer commit. A quote the pool
 * no longer gives, or a deadline too near for signing, asks for a new quote.
 */
async function prepareRequest<Q extends RequestQuote, P extends PreparedRequest<Q>>(
  services: RequestServices<Q, P>,
  trader: Caller,
  requestId: string,
  reviewed: Q,
): Promise<P | LiquidityRequestStatus> {
  const { kind } = services;
  const { input, settlementDeadline } = reviewed;
  const deadline = Date.parse(settlementDeadline);
  if (new Date(deadline).toJSON() !== settlementDeadline) throw createQuoteChanged(kind);
  const traderAccountId = trader.account.id;
  const existing = await services.findPreparation(requestId);
  if (existing && existing.traderAccountId !== traderAccountId) throw createRequestConflict(kind);
  let saved = existing;
  if (!existing) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < signingWindowMs || remainingMs > LIQUIDITY_SETTLEMENT_WINDOW_MS) throw createQuoteChanged(kind);
    await requireRunningPool(services.db, kind, input.poolId);
    const { party, pool, quote } = await services.requireQuote(trader, input, settlementDeadline);
    if (!services.isSameQuote(quote, reviewed)) throw createQuoteChanged(kind);
    const beginOffset = await services.loadLedgerEnd();
    const { preparation, settlementId } = await services.prepare(trader, party, pool, requestId, quote);
    saved = await services.savePreparation(traderAccountId, { preparation, beginOffset, settlementId });
  }
  if (!saved || !services.isSameQuote(saved.stored.preparation.quote, reviewed)) throw createRequestConflict(kind);
  const { preparation } = saved.stored;
  if (existing || saved.recorded) {
    const status = await recordLiquidityRequest(services, saved.stored, saved.recorded);
    if (
      status.outcome !== 'pending' ||
      (preparation.wallet === 'snap' && isPreparationExpired(preparation.snap.expiresAt))
    )
      return status;
    if (deadline - Date.now() < signingWindowMs) throw createQuoteChanged(kind);
  }
  return preparation;
}

/**
 * Records allocations found on Canton and reports the result of a recorded request. Expiry requires a synchronizer
 * checkpoint and a complete history scan.
 */
async function recordLiquidityRequest<Q extends RequestQuote, P extends PreparedRequest<Q>>(
  services: RequestServices<Q, P>,
  stored: StoredRequestPreparation<P>,
  recorded: boolean,
): Promise<LiquidityRequestStatus> {
  const { preparation } = stored;
  const { requestId } = preparation;
  if (!recorded) {
    const submissionDeadline = getSubmissionDeadline(preparation);
    // Read the participant's checkpoint before scanning through that point for the final time.
    const expired = await isPastDeadline(submissionDeadline, services);
    const allocations = await services.findAllocations(stored);
    if (!allocations) return { outcome: expired ? 'expired' : 'pending', requestId };
    await services.saveRecordedRequest(requestId, allocations);
  }
  return { outcome: 'confirmed', requestId, result: await loadRequestResult(services.db, services.kind, requestId) };
}

const RECORD_CHECK_LIMIT = 8;
const RECORD_CHECK_RETRY_MS = 5_000;
const RECORD_CHECK_MAX_RETRY_MS = 300_000;

/**
 * Records the requests whose allocations Canton holds, even if the trader disconnects before the DEX hears from
 * them, and stops checking those the ledger proves expired. A failed check waits twice as long as the one before it,
 * up to `RECORD_CHECK_MAX_RETRY_MS`, until a check runs.
 */
async function recordLiquidityRequests<Q extends RequestQuote, P extends PreparedRequest<Q>>(
  services: RequestServices<Q, P>,
  onError: (error: unknown, requestId: string) => void,
) {
  const { db, kind } = services;
  const pending = await services.takeUnrecordedRequests(RECORD_CHECK_LIMIT, RECORD_CHECK_RETRY_MS);
  await Promise.all(
    pending.map(async ({ stored, failures }) => {
      const { requestId } = stored.preparation;
      try {
        const status = await recordLiquidityRequest(services, stored, false);
        if (status.outcome === 'expired') await markRequestExpired(db, kind, requestId);
        else if (failures > 0) await clearRecordCheckFailures(db, kind, requestId);
      } catch (error) {
        onError(error, requestId);
        const retryDelayMs = Math.min(RECORD_CHECK_RETRY_MS * 2 ** failures, RECORD_CHECK_MAX_RETRY_MS);
        await saveRecordCheckFailure(db, kind, requestId, retryDelayMs);
      }
    }),
  );
}

async function requireStoredRequest<Q extends RequestQuote, P extends PreparedRequest<Q>>(
  services: RequestServices<Q, P>,
  trader: Caller,
  requestId: string,
) {
  const row = await services.findPreparation(requestId);
  if (!row || row.traderAccountId !== trader.account.id)
    throw new HttpError(404, `No ${services.kind} request with this ID`);
  return row;
}

/**
 * The request's status: confirmed with its result once Canton recorded its allocations, expired once it can no longer
 * commit.
 */
async function reconcileRequest<Q extends RequestQuote, P extends PreparedRequest<Q>>(
  services: RequestServices<Q, P>,
  trader: Caller,
  requestId: string,
): Promise<LiquidityRequestStatus> {
  const { stored, recorded } = await requireStoredRequest(services, trader, requestId);
  return recordLiquidityRequest(services, stored, recorded);
}

/**
 * Executes the transaction the Snap wallet signed, once, and reports the status Canton then records. An explicit
 * rejection of a request that is still pending asks for a new quote.
 */
async function submitRequest<Q extends RequestQuote, P extends PreparedRequest<Q>>(
  services: RequestServices<Q, P>,
  trader: Caller,
  requestId: string,
  { signature }: LiquidityRequestSubmission,
): Promise<LiquidityRequestStatus> {
  const { stored, recorded } = await requireStoredRequest(services, trader, requestId);
  const { preparation } = stored;
  if (preparation.wallet !== 'snap') throw new AccessDenied();
  const prior = await recordLiquidityRequest(services, stored, recorded);
  if (prior.outcome !== 'pending' || isPreparationExpired(preparation.snap.expiresAt)) return prior;
  const party = await requireSigningParty(services.db, trader);
  const { snap, command } = preparation;
  if (party.wallet !== 'snap' || party.partyId !== command.partyId) throw new AccessDenied();
  verifySignedHash(party.publicKey, snap.hash, signature);
  const rejection = await services.execute(trader, party, snap.preparedTransaction, signature).catch(toLedgerRejection);
  const status = await recordLiquidityRequest(services, stored, false);
  // A retried command can fail even when its first submission committed.
  if (status.outcome === 'pending' && rejection)
    throw new HttpError(
      409,
      `Canton rejected the signed ${services.kind}. Review a new quote.`,
      REQUEST_PROBLEM_CODES[services.kind].rejected,
      rejection,
    );
  return status;
}

const FUND_RETURN_PASS_SIZE = 8;
/** Longer than the ledger reads and the command of one fund return, each bounded by the HTTP deadline. */
const FUND_RETURN_LEASE_MS = 300_000;
const FUND_RETURN_RETRY_MS = 30_000;

/**
 * Returns the locked funds of the requests of the kind that closed without settling, a few per pass. A failed return
 * waits twice as long as the one before it, behind the requests that came due meanwhile, and is given up after
 * `FUND_RETURN_MAX_FAILURES` failures: the trader withdraws those funds once the deadline passes.
 */
export async function returnUnsettledRequestFunds<K extends LiquidityRequestKind>(
  db: Db,
  kind: K,
  ledger: {
    returnRequestFunds: (poolId: string, request: KindSettlementRequest<K>, reason: CancelReason) => Promise<void>;
  },
  onError: (error: unknown, requestId: string) => void,
) {
  const requests = await takeUnreturnedRequests(db, kind, FUND_RETURN_PASS_SIZE, FUND_RETURN_LEASE_MS);
  await Promise.all(
    requests.map(async ({ poolId, result, request, failures }) => {
      const { requestId } = request.preparation;
      try {
        await ledger.returnRequestFunds(poolId, request, toCancelReason(result));
        await saveFundsReturned(db, kind, requestId);
      } catch (error) {
        const givenUp = isFundReturnGivenUp(failures + 1);
        onError(givenUp ? new Error('Gave up returning the funds', { cause: error }) : error, requestId);
        await saveFundReturnFailure(db, kind, requestId, givenUp ? undefined : FUND_RETURN_RETRY_MS * 2 ** failures);
      }
    }),
  );
}

type LedgerServices<L> = { readonly db: Db; readonly ledger: L };

/** The use cases of one kind of liquidity request. Each builds the kind's services from the database and ledger. */
export function createRequestWorkflow<
  L,
  Q extends RequestQuote,
  P extends PreparedRequest<Q>,
  T extends LiquidityRequestSummary,
>(
  createServices: (services: LedgerServices<L>) => RequestServices<Q, P>,
  loadPage: (db: Db, pools: readonly PoolSummary[], query: LiquidityRequestListQuery) => Promise<RequestPageResult<T>>,
) {
  return {
    quote: (services: LedgerServices<L>, trader: Caller, input: Q['input']) =>
      quoteRequest(createServices(services), trader, input),
    prepare: (services: LedgerServices<L>, trader: Caller, requestId: string, reviewed: Q) =>
      prepareRequest(createServices(services), trader, requestId, reviewed),
    submit: (services: LedgerServices<L>, trader: Caller, requestId: string, submission: LiquidityRequestSubmission) =>
      submitRequest(createServices(services), trader, requestId, submission),
    reconcile: (services: LedgerServices<L>, trader: Caller, requestId: string) =>
      reconcileRequest(createServices(services), trader, requestId),
    /** Records the requests whose allocations Canton holds, even if the trader disconnects first. */
    record: (services: LedgerServices<L>, onError: (error: unknown, requestId: string) => void) =>
      recordLiquidityRequests(createServices(services), onError),
    /** One page of the requests in the operator's delegated pools, newest first, with those pools. */
    list: (services: VenueServices, operator: Caller, query: LiquidityRequestListQuery) =>
      listOperatorRequests(services, operator, (pools) => loadPage(services.db, pools, query)),
  };
}

/** The use cases of one kind of liquidity request that its routes call. */
export type RequestWorkflow<L, Q extends RequestQuote> = Omit<
  ReturnType<typeof createRequestWorkflow<L, Q, PreparedRequest<Q>, LiquidityRequestSummary>>,
  'record'
>;
