import type { Family } from '../platform/families.js';
import type {
  Confirmation,
  CancellationConfirmation,
  PendingCancellation,
  Fill,
  History,
  MonitoredQueue,
  Pending,
  Plan,
  Policy,
  PreviewStep,
  QueueRequest,
  RequestRef,
  Selection,
  Settlement,
  SettlementStatus,
  Snapshot,
  Trigger,
  UpdatePolicy,
} from './model.js';

/** A definitely rejected batch submission attempt; none of that attempt's token transfers committed. */
export class SettlementRejected extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Ledger evidence, or a durable preparation failure, proves that this command can never commit. */
export class SettlementExcluded extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Identifies the request and failure that stopped settlement preflight. */
export class RequestBlocked extends Error {
  constructor(
    readonly request: RequestRef,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Settlement's view of the ledger. */
export interface SettlementLedger {
  snapshot(poolId: string): Promise<Snapshot>;
  /** A successor has accepted and this backend can cancel the previous operator's requests. */
  operatorChangeReady(poolId: string, previousOperator: string): Promise<boolean>;
  /** Evaluates requests sequentially; returns ordered fills or throws RequestBlocked. */
  preflight(snapshot: Snapshot, requests: readonly QueueRequest[]): Promise<Fill[]>;
  /** Records each projected state, marking requests after the first block as unevaluated. */
  preview(snapshot: Snapshot, requests: readonly QueueRequest[]): Promise<PreviewStep[]>;
  submit(pending: Pending): Promise<Confirmation>;
  /** Checks commitment or exclusion evidence before replay; undefined means the outcome is unknown. */
  recover(pending: Pending): Promise<Confirmation | undefined>;
}

/** The durable settlement queues and batches; `now` values are nanoseconds. */
export interface SettlementProgress {
  policy(poolId: string, family: Family): Promise<Policy>;
  updatePolicy(poolId: string, family: Family, input: UpdatePolicy, now: bigint): Promise<Policy>;
  find(id: string): Promise<Settlement | undefined>;
  get(id: string): Promise<Settlement>;
  findIntent(poolId: string, id: string, selection: Selection | null): Promise<Settlement | undefined>;
  plan(
    poolId: string,
    family: Family,
    retryOf: string | null,
    requestId: string | null,
    snapshot: Snapshot,
    now: bigint,
  ): Promise<Plan>;
  setDeferred(poolId: string, reference: RequestRef, deferred: boolean, now: bigint): Promise<void>;
  history(
    poolId: string,
    type: Family | null,
    status: SettlementStatus | null,
    before: string | null,
    limit: number,
  ): Promise<History>;
  list(poolId: string | null, poolIds?: readonly string[]): Promise<Settlement[]>;
  automaticPools(poolIds?: readonly string[]): Promise<string[]>;
  isPaused(poolId: string): Promise<boolean>;
  operatorChanges(poolIds?: readonly string[]): Promise<{ poolId: string; previousOperator: string }[]>;
  cancelForOperatorChange(poolId: string, previousOperator: string, now: bigint): Promise<void>;
  pending(): Promise<Pending[]>;
  claim(
    poolId: string,
    id: string,
    trigger: Trigger,
    snapshot: Snapshot,
    clock: () => bigint,
    selection?: Selection | null,
  ): Promise<Pending | undefined>;
  keepPrefix(
    id: string,
    prefix: readonly RequestRef[],
    blocked: RequestRef,
    code: string,
    reason: string,
    stateVersion: string,
    now: bigint,
  ): Promise<boolean>;
  rejectPreparation(
    id: string,
    blocked: RequestRef,
    code: string,
    reason: string,
    stateVersion: string,
    now: bigint,
  ): Promise<void>;
  cancelPreparation(id: string, code: string, reason: string | null, now: bigint): Promise<void>;
  authorizeDispatch(
    id: string,
    fills: readonly Fill[],
    snapshot: Snapshot,
    clock: () => bigint,
  ): Promise<Pending | undefined>;
  unresolved(id: string, now: bigint): Promise<void>;
  beginRecovery(id: string, now: bigint): Promise<boolean>;
  rejectSubmission(id: string, code: string, reason: string, now: bigint, blocked?: RequestRef): Promise<void>;
  excludeSubmission(id: string, code: string, reason: string, now: bigint): Promise<void>;
  confirm(id: string, confirmation: Confirmation): Promise<void>;
  monitoring(poolId: string, snapshot: Snapshot, now: bigint): Promise<MonitoredQueue>;
  queue(poolId: string): Promise<QueueRequest[]>;
}

/** Tracks allocation release through the request reservation; cancellation consumes no pool state. */
export interface CancellationProgress {
  pendingCancellations(): Promise<PendingCancellation[]>;
  beginCancellation(pending: PendingCancellation): Promise<PendingCancellation | undefined>;
  confirmCancellation(pending: PendingCancellation, confirmation: CancellationConfirmation): Promise<void>;
  retryCancellation(pending: PendingCancellation, now: bigint): Promise<void>;
  failCancellation(pending: PendingCancellation, code: string, message: string, now: bigint): Promise<void>;
}

export interface CancellationLedger {
  cancel(pending: PendingCancellation): Promise<CancellationConfirmation>;
  recoverCancellation(pending: PendingCancellation): Promise<CancellationConfirmation | undefined>;
}

/** This first submission was definitely rejected, or its command could never be prepared. */
export class CancellationRejected extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly notPrepared = false,
  ) {
    super(message);
  }
}

/** Complete history proves that a released input or revoked grant prevents this command from committing. */
export class CancellationExcluded extends Error {}
