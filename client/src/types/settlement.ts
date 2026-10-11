import type { RequestType, TaggedRequest } from './activity.js';
import type { DepositResult, WithdrawalResult } from './liquidity.js';
import type { InstrumentId, PoolPause } from './pool.js';

/** Names one request in a batch or at the head of its queue. */
export interface SettlementRequestRef {
  type: RequestType;
  requestId: string;
}

/**
 * Batch status. `UNRESOLVED` means the ledger outcome is still unknown and the
 * backend is reconciling it. `REJECTED` is terminal and means no request in the
 * batch was filled.
 */
export type SettlementStatus = 'PREPARING' | 'SUBMITTING' | 'UNRESOLVED' | 'CONFIRMED' | 'REJECTED' | 'CANCELLED';

/** Whether an operator or the backend worker started the batch. */
export type SettlementTrigger = 'MANUAL' | 'AUTOMATIC';

/**
 * Stored batching settings for one request type in one pool.
 *
 * Each queue has separate settings. `version` increments on every accepted
 * update and must match the version supplied by the next update.
 *
 * Automatic dispatch selects only enabled queues, up to their configured
 * `batchSize`. An automatic swap batch waits until the queue can fill it. An
 * automatic deposit or withdrawal batch can start with fewer requests.
 */
export interface SettlementPolicy {
  poolId: string;
  type: RequestType;
  automaticEnabled: boolean;
  batchSize: number;
  /** The server-configured maximum batch size. */
  maxBatchSize: number;
  version: number;
  updatedAt: string;
}

/** A policy update. A stale `expectedVersion` causes a conflict. */
export interface UpdateSettlementPolicy {
  automaticEnabled: boolean;
  batchSize: number;
  expectedVersion: number;
}

/**
 * A preview's proposed batch, checked again before settlement starts.
 *
 * `type` identifies the queue. `stateVersion` identifies the observed pool
 * state; `policyVersion` identifies that queue's policy. Updating another
 * queue's policy leaves this policy version unchanged. `requests` lists the
 * batch members in settlement order. `retryOf` names a rejected or cancelled batch
 * whose eligible members are selected again. One request with no `retryOf`
 * can select any eligible request in its queue.
 */
export interface SettlementSelection {
  type: RequestType;
  retryOf: string | null;
  stateVersion: string;
  policyVersion: number;
  requests: readonly SettlementRequestRef[];
}

/**
 * Starts a manual batch. Reusing the key with the same pool and selection
 * returns the existing batch; changing either causes a conflict.
 *
 * With a `selection`, the backend claims exactly those members. Changed pool
 * state, queue policy or selected membership causes a conflict at claim time.
 * Changes before dispatch can cancel the claimed batch. Without a selection,
 * the backend selects the next eligible queue prefix.
 */
export interface RunSettlementInput {
  idempotencyKey: string;
  selection?: SettlementSelection;
}

/**
 * A pool's confirmed reserves at one ledger state.
 *
 * `invariant` is the product of the reserves; `spotPrice` is quote reserve
 * divided by base reserve. An empty pool has no `spotPrice`.
 */
export interface PoolReserves {
  stateId: string;
  baseReserve: string;
  quoteReserve: string;
  /** Missing or null when LP supply was not captured in this snapshot. */
  lpTokenSupply?: string | null;
  spotPrice: string | null;
  invariant: string;
}

/**
 * Projected or confirmed settlement amounts for one request.
 *
 * At `SUBMITTING`, the backend records preflight estimates against observed
 * reserves. A `CONFIRMED` batch contains the amounts paid on the ledger.
 * Fills recorded under other statuses remain estimates.
 */
export type SettlementFill =
  | {
      type: 'swap';
      requestId: string;
      amountOut: string;
      outputInstrument: InstrumentId;
      /** Missing or null when the execution fee was not recorded. */
      feeBps?: string | null;
      actualFeeAmount?: string | null;
    }
  | ({ type: 'deposit'; requestId: string } & DepositResult)
  | ({ type: 'withdraw'; requestId: string } & WithdrawalResult);

/**
 * A settlement batch and its recorded outcome.
 *
 * `before` is recorded when the batch is created and refreshed at dispatch and
 * confirmation. `after` is recorded only on ledger confirmation. Use `status`
 * to interpret the outcome: `CONFIRMED` proves settlement, while an unresolved
 * outcome may still have settled on the ledger.
 */
export interface Settlement {
  settlementId: string;
  poolId: string;
  trigger: SettlementTrigger;
  status: SettlementStatus;
  requests: readonly SettlementRequestRef[];
  fills: readonly SettlementFill[];
  before: PoolReserves | null;
  after: PoolReserves | null;
  /** The policy version the batch was selected under. */
  policyVersion: number;
  createdAt: string;
  updatedAt: string;
  updateId: string | null;
  errorCode: string | null;
  error: string | null;
  /** The rejected or cancelled batch retried by this batch; its record is unchanged. */
  retryOf: string | null;
}

/** One page of a pool's batches, newest first. */
export interface SettlementHistory {
  items: readonly Settlement[];
  /** Pass as `before` to read older batches; null when no older page remains. */
  nextCursor: string | null;
}

/** Server-side filters and pagination for one pool's batches. */
export interface SettlementHistoryQuery {
  type?: RequestType;
  status?: SettlementStatus;
  before?: string;
  /** Page size from 1 to 100; defaults to 25. */
  limit?: number;
}

/** Projected reserves and LP supply from settlement preflight. */
export interface ProjectedPoolState {
  baseReserve: string;
  quoteReserve: string;
  lpTokenSupply: string;
  spotPrice: string | null;
  invariant: string;
}

/**
 * A projected output compared with the request's signed minimum.
 *
 * `headroomBps` is the margin above the minimum, in basis points of the output
 * amount, rounded toward zero. It is null when the output amount is zero.
 */
export interface SettlementOutputCheck {
  instrument: InstrumentId;
  amount: string;
  minimum: string;
  headroomBps: string | null;
}

/**
 * One preview request, checked against the state projected after earlier members.
 *
 * - `VALID`: preflight projects settlement at `after`; the ledger checks the
 *   request again when the batch runs.
 * - `BLOCKED`: the first request that fails preflight. `after` is null and
 *   `error` explains the failure.
 * - `NOT_EVALUATED`: a request after a blocked member, skipped by preflight.
 *
 * `fill` is an estimate with the same shape as a confirmed fill. Its `actual*`
 * field names do not indicate a ledger payment.
 */
export interface SettlementPreviewStep {
  request: SettlementRequestRef;
  status: 'VALID' | 'BLOCKED' | 'NOT_EVALUATED';
  fill: SettlementFill | null;
  before: ProjectedPoolState;
  after: ProjectedPoolState | null;
  outputs: readonly SettlementOutputCheck[];
  errorCode: string | null;
  error: string | null;
}

/**
 * A queue batch projected from one observed pool state.
 *
 * Pass `selection` to `run` to claim this batch's exact membership. `executable`
 * indicates whether the observed pause, active batch and preflight results allow
 * dispatch. It does not determine the order in which other queues settle.
 */
export interface SettlementPreview {
  selection: SettlementSelection;
  pool: PoolSnapshot;
  steps: readonly SettlementPreviewStep[];
  activeSettlementId: string | null;
  executable: boolean;
}

/**
 * Settlement health derived from the pool's ledger state:
 *
 * - `READY`: backed, and the settlement delegation is in place.
 * - `EMPTY`: no reserves or LP supply, with delegation in place for an initial deposit.
 * - `BACKING_MISMATCH`: its holdings do not match its reserves.
 * - `DELEGATION_MISSING`: the settlement authority is gone.
 */
export type PoolHealth = 'READY' | 'EMPTY' | 'BACKING_MISMATCH' | 'DELEGATION_MISSING';

/**
 * Ledger state observed at `ledgerOffset` and `observedAt`, with pause status
 * read from the database. Use the offset and time to assess snapshot freshness.
 * `health` describes ledger conditions independently of the pause.
 */
export interface PoolSnapshot extends PoolPause {
  poolId: string;
  /** Observed state, configuration and delegation contract IDs, as `state:config:delegation`. */
  version: string;
  reserves: PoolReserves;
  lpTokenSupply: string;
  /** Quote per base configured by the DVV to price the initial deposit. */
  initialRatio: string;
  feeBps: string;
  health: PoolHealth;
  /** Health problem details; null at `READY` and for an empty pool. */
  reason: string | null;
  observedAt: string;
  ledgerOffset: number;
}

/**
 * Stored queue data and an observed ledger snapshot for one pool.
 *
 * `policies` contains one entry per request `type`. Identify policies by type.
 * A pool runs one batch at a time across all three queues.
 *
 * The counts cover specific statuses, not the full queue:
 *
 * - `readyCount` counts non-deferred requests recorded as `READY`. Preflight
 *   reprices each request before settlement, so readiness does not guarantee
 *   that a request can settle.
 * - `pendingCount` counts requests whose ledger command is pending: submission,
 *   withdrawal, recovery or cancellation, including unresolved outcomes.
 *   Blocked and settling requests are excluded from both counts.
 */
export interface SettlementMonitoring {
  poolId: string;
  policies: readonly SettlementPolicy[];
  readyCount: number;
  pendingCount: number;
  /** The first non-deferred blocked request in queue order. */
  blockedRequest: SettlementRequestRef | null;
  blockedReason: string | null;
  oldestSubmittedAt: string | null;
  nearestDeadline: string | null;
  activeSettlement: Settlement | null;
  /** The ledger snapshot for this call. If the snapshot read fails, the call fails. */
  pool: PoolSnapshot;
}

/**
 * Which requests to include in a pool queue read.
 *
 * `READY` is the default and includes non-deferred requests recorded as ready.
 * `active` includes queued requests being submitted, reconciled, settled,
 * cancelled, withdrawn or recovered, plus ready and blocked requests regardless
 * of deferral, and deferred requests that have expired. Prepared requests and
 * non-deferred expired requests are excluded. Settlement still requires preflight
 * and ledger validation.
 */
export type SettlementQueueFilter = 'READY' | 'active';

/**
 * One queued request. Swaps, deposits and withdrawals each queue in their own FIFO.
 *
 * `deferred` is an operator's scheduling hold, independent of request status.
 * Batches skip held requests. Releasing the hold moves a request to the tail of
 * its queue. Allocations remain locked and the original deadline still applies.
 */
export type SettlementRequest = TaggedRequest & { deferred: boolean };
