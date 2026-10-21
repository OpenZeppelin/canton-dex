import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Selectable, type UpdateObject } from 'kysely';
import { Value } from 'typebox/value';
import { readRequest } from '../liquidity/store.js';
import { initialBatchSize, lockPool, nextArrival } from '../operations/queues.js';
import {
  isUniqueViolation,
  type Database,
  type RequestsTable,
  type SettlementBatchesTable,
} from '../platform/database.js';
import type { Family } from '../platform/families.js';
import { CodedFailure, Conflict, InvalidRequest, NotFound, PoolPaused } from '../platform/errors.js';
import { jsonText } from '../platform/json.js';
import {
  enumeration,
  list,
  object,
  parseInstant,
  pathUuid,
  present,
  requirePageSize,
  strictBase64Url,
} from '../platform/request.js';
import { stored } from '../platform/stored.js';
import { epochNanos, instantText, isoInstant } from '../platform/time.js';
import { readSwap } from '../swaps/store.js';
import {
  BATCH_IN_FLIGHT,
  CancellationIntent,
  CANCELLATION_NOT_PREPARED,
  cancellationReason,
  type CancellationConfirmation,
  type PendingCancellation,
  FAMILIES,
  fillRef,
  IDEMPOTENCY_CONFLICT,
  liquidityRequest,
  POLICY_CHANGED,
  OPERATOR_CHANGED,
  POOL_CHANGED,
  poolIdOf,
  QUEUE_CHANGED,
  reference,
  REQUEST_NOT_READY,
  requireFamily,
  RETRY_NOT_ALLOWED,
  sameRef,
  sameRefs,
  sameSelection,
  selection,
  settlementDeadlineOf,
  swapRequest,
  type Confirmation,
  Fill,
  type History,
  type MonitoredQueue,
  type Pending,
  type Plan,
  type Policy,
  type QueueRequest,
  RequestRef,
  Reserves,
  Selection,
  type Settlement,
  type SettlementStatus,
  type Snapshot,
  type Trigger,
  type UpdatePolicy,
} from './model.js';
import type { CancellationProgress, SettlementProgress } from './ports.js';
import { prefix, queueOrder, select, SELECTABLE_STATUSES } from './selection.js';

type Executor = Kysely<Database>;
type BatchRow = Selectable<SettlementBatchesTable>;
type RequestRow = Selectable<RequestsTable>;
const DAML_MAX_BATCH_SIZE = 20;
const INVALID_HISTORY_CURSOR = 'Invalid history cursor';
const LIST_LIMIT = 100;
const PENDING_STATUSES = new Set([
  'SUBMITTING',
  'UNRESOLVED',
  'WITHDRAWING',
  'WITHDRAWAL_UNRESOLVED',
  'RECOVERING',
  'RECOVERY_UNRESOLVED',
  'CANCELLING',
]);
const ACTIVE_BATCH_STATUSES = ['PREPARING', 'SUBMITTING', 'UNRESOLVED'] as const;
const EXPIRY_REASON = 'Settlement deadline passed. Recover the locked allocations.';
const RELEASE_EXPIRY_REASON = 'Settlement deadline passed. Withdraw the locked allocation.';
const CURSOR_DECODER = new TextDecoder('utf-8');
interface QueueState {
  readonly pausedAt: string | null;
  readonly policies: readonly Policy[];
  readonly activeId: string | null;
  readonly lastProcessedFamily: Family | null;
}
function familyPolicy(state: QueueState, family: Family): Policy {
  const policy = state.policies.find((candidate) => candidate.type === family);
  if (!policy) throw new Error(`The ${family} queue has no policy`);
  return policy;
}
/** A fill's discriminator accepts the same stored enum ordinals as other persisted fields. */
export function readFill(value: unknown): Fill {
  const fields = present(object(value), 'fill');
  return Value.Decode(Fill, { ...fields, type: present(enumeration(fields.type, FAMILIES), 'fill type') });
}
function readSelection(value: unknown): Selection {
  const intent = Value.Decode(Selection, value);
  return selection(intent.type, intent.retryOf, intent.stateVersion, intent.policyVersion, intent.requests);
}
function queued(row: RequestRow): QueueRequest {
  return row.family === 'swap'
    ? swapRequest(readSwap(row), row.deferred_at !== null)
    : liquidityRequest(readRequest(row), row.deferred_at !== null);
}
function toSettlement(row: BatchRow): Settlement {
  return {
    settlementId: row.id,
    poolId: row.pool_id,
    trigger: row.trigger,
    status: row.status,
    requests: stored('settlement requests', row.requests, (value) =>
      list(value, (item) => Value.Decode(RequestRef, item)),
    ),
    fills: stored('settlement fills', row.fills, (value) => list(value, readFill)),
    before:
      row.reserves_before === null
        ? null
        : stored('reserves before', row.reserves_before, (value) => Value.Decode(Reserves, value)),
    after:
      row.reserves_after === null
        ? null
        : stored('reserves after', row.reserves_after, (value) => Value.Decode(Reserves, value)),
    policyVersion: row.policy_version,
    createdAt: isoInstant(row.created_at),
    updatedAt: isoInstant(row.updated_at),
    updateId: row.update_id,
    errorCode: row.error_code,
    error: row.error,
    retryOf: row.retry_of,
  };
}
function earliest(instants: readonly string[]): string | null {
  return instants.reduce<string | null>(
    (first, at) => (first === null || epochNanos(at) < epochNanos(first) ? at : first),
    null,
  );
}
function cursorBoundary(before: string): { readonly createdAt: string; readonly id: string } {
  const bytes = strictBase64Url(before);
  if (!bytes) throw new InvalidRequest(INVALID_HISTORY_CURSOR);
  const parts = CURSOR_DECODER.decode(bytes).split('|');
  const [time, id] = parts;
  if (parts.length !== 2 || time === undefined || id === undefined) throw new InvalidRequest(INVALID_HISTORY_CURSOR);
  return { createdAt: instantText(parseInstant(time)), id: pathUuid(id) };
}
function historyCursor(last: Settlement): string {
  return Buffer.from(`${last.createdAt}|${last.settlementId}`, 'utf8').toString('base64url');
}
/** Durable per-pool queues. Admission, selection, dispatch and cancellation share the pool lock. */
export class SettlementStore implements SettlementProgress, CancellationProgress {
  constructor(
    private readonly db: Executor,
    private readonly maxBatchSize: number,
  ) {
    if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1 || maxBatchSize > DAML_MAX_BATCH_SIZE)
      throw new RangeError(`Maximum batch size must be between 1 and ${String(DAML_MAX_BATCH_SIZE)}`);
  }
  async policy(poolId: string, family: Family): Promise<Policy> {
    requireFamily(family);
    return this.db.transaction().execute(async (trx) => familyPolicy(await this.lockQueue(trx, poolId), family));
  }
  async updatePolicy(poolId: string, family: Family, input: UpdatePolicy, now: bigint): Promise<Policy> {
    requireFamily(family);
    if (input.batchSize < 1 || input.batchSize > this.maxBatchSize)
      throw new CodedFailure(400, 'INVALID_BATCH_SIZE', 'Batch size exceeds the configured limit');
    return this.db.transaction().execute(async (trx) => {
      await this.lockQueue(trx, poolId);
      const changed = await sql`UPDATE pool_request_queues SET automatic_enabled=${input.automaticEnabled},
        batch_size=${input.batchSize},policy_version=policy_version+1,blocked_version=NULL,updated_at=${instantText(now)}::timestamptz
        WHERE pool_id=${poolId} AND family=${family} AND policy_version=${input.expectedVersion}`.execute(trx);
      if (changed.numAffectedRows !== 1n)
        throw new Conflict('The settlement policy changed. Refresh it before saving.', POLICY_CHANGED);
      return familyPolicy(await this.lockQueue(trx, poolId), family);
    });
  }
  async find(id: string, db: Executor = this.db): Promise<Settlement | undefined> {
    const row = await db.selectFrom('settlement_batches').selectAll().where('id', '=', id).executeTakeFirst();
    return row ? toSettlement(row) : undefined;
  }
  async get(id: string, db: Executor = this.db): Promise<Settlement> {
    const batch = await this.find(id, db);
    if (!batch) throw new NotFound();
    return batch;
  }
  /** The idempotency key must repeat both pool and frozen selection. */
  async findIntent(
    poolId: string,
    id: string,
    intent: Selection | null,
    db: Executor = this.db,
  ): Promise<Settlement | undefined> {
    const row = await db.selectFrom('settlement_batches').selectAll().where('id', '=', id).executeTakeFirst();
    if (!row) return undefined;
    const storedIntent = row.selection === null ? null : stored('settlement selection', row.selection, readSelection);
    if (row.pool_id !== poolId || !sameSelection(storedIntent, intent))
      throw new Conflict('This key belongs to a different settlement intent', IDEMPOTENCY_CONFLICT);
    return toSettlement(row);
  }
  async plan(
    poolId: string,
    family: Family,
    retryOf: string | null,
    requestId: string | null,
    snapshot: Snapshot,
    now: bigint,
  ): Promise<Plan> {
    requireFamily(family);
    if (retryOf !== null && requestId !== null)
      throw new InvalidRequest('Choose either a batch retry or an individual request');
    return this.db.transaction().execute(async (trx) => {
      const state = await this.lockQueue(trx, poolId);
      await this.expireReady(trx, poolId, now);
      const policy = familyPolicy(state, family);
      const requests = await this.candidates(trx, poolId, family, retryOf, policy.batchSize, requestId);
      return {
        selection: selection(family, retryOf, snapshot.version, policy.version, requests.map(reference)),
        pausedAt: state.pausedAt,
        requests,
        activeSettlementId: state.activeId,
      };
    });
  }
  /** Selects a singleton, a FIFO prefix, or eligible requests from a rejected or cancelled batch. */
  private async candidates(
    trx: Executor,
    poolId: string,
    family: Family,
    retryOf: string | null,
    limit: number,
    requestId: string | null = null,
  ): Promise<QueueRequest[]> {
    const requests = (await this.queue(poolId, trx)).filter((request) => request.type === family);
    if (requestId !== null) {
      const match = requests.find(
        (request) =>
          reference(request).requestId === requestId &&
          !request.deferred &&
          SELECTABLE_STATUSES.has(request.request.status),
      );
      if (!match) throw new Conflict('Request is no longer eligible. Refresh the preview.', QUEUE_CHANGED);
      return [match];
    }
    if (retryOf === null) return prefix(requests, limit);
    const previous = await this.get(retryOf, trx);
    if (
      previous.poolId !== poolId ||
      !['REJECTED', 'CANCELLED'].includes(previous.status) ||
      previous.requests.some((ref) => ref.type !== family)
    )
      throw new Conflict(
        'Only a rejected or cancelled batch from this pool and queue can be retried',
        RETRY_NOT_ALLOWED,
      );
    return prefix(
      previous.requests.flatMap((ref) => {
        const request = requests.find((candidate) => sameRef(reference(candidate), ref));
        return request && SELECTABLE_STATUSES.has(request.request.status) ? [request] : [];
      }),
      limit,
    );
  }
  private async selected(
    trx: Executor,
    poolId: string,
    policy: Policy,
    snapshot: Snapshot,
    intent: Selection,
  ): Promise<QueueRequest[]> {
    if (snapshot.version !== intent.stateVersion)
      throw new Conflict('Pool changed. Refresh the preview.', POOL_CHANGED);
    if (policy.version !== intent.policyVersion)
      throw new Conflict('Policy changed. Refresh the preview.', POLICY_CHANGED);
    const [single] = intent.requests;
    const requestId = intent.retryOf === null && intent.requests.length === 1 && single ? single.requestId : null;
    // Selection validates its family; singleton selection must retain the same public reference.
    const requests = await this.candidates(trx, poolId, intent.type, intent.retryOf, policy.batchSize, requestId);
    if (!sameRefs(requests.map(reference), intent.requests))
      throw new Conflict('Queue changed. Refresh the preview.', QUEUE_CHANGED);
    return requests;
  }
  /** Defers an unexpired ready or blocked request, or returns it to READY at its family queue's tail. */
  async setDeferred(poolId: string, ref: RequestRef, deferred: boolean, now: bigint): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const state = await this.lockQueue(trx, poolId);
      if (state.activeId !== null)
        throw new Conflict("Wait for this pool's active settlement to finish", BATCH_IN_FLIGHT);
      const request = await this.findRequest(trx, ref);
      if (!request || poolIdOf(request) !== poolId) throw new NotFound();
      if (!SELECTABLE_STATUSES.has(request.request.status) || epochNanos(settlementDeadlineOf(request)) <= now)
        throw new Conflict('Only unexpired ready or blocked requests can be deferred or returned', REQUEST_NOT_READY);
      if (request.deferred === deferred) return;
      const at = instantText(now);
      const returned = deferred
        ? {}
        : {
            arrival_sequence: await nextArrival(trx, poolId, ref.type),
            status: 'READY',
            error_code: null,
            error: null,
            updated_at: at,
          };
      await trx
        .updateTable('requests')
        .set({ deferred_at: deferred ? at : null, ...returned })
        .where('id', '=', ref.requestId)
        .where('family', '=', ref.type)
        .execute();
      await this.clearFamily(trx, poolId, ref.type, at);
    });
  }
  async history(
    poolId: string,
    type: Family | null,
    status: SettlementStatus | null,
    before: string | null,
    limit: number,
  ): Promise<History> {
    if (type !== null) requireFamily(type);
    requirePageSize(limit);
    const boundary = before === null ? null : cursorBoundary(before);
    let query = this.db.selectFrom('settlement_batches').selectAll().where('pool_id', '=', poolId);
    if (type !== null) query = query.where(sql<boolean>`requests->0->>'type'=${type}`);
    if (status !== null) query = query.where('status', '=', status);
    if (boundary !== null)
      query = query.where(sql<boolean>`(created_at,id)<(${boundary.createdAt}::timestamptz,${boundary.id}::uuid)`);
    const rows = await query
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit + 1)
      .execute();
    const items = rows.slice(0, limit).map(toSettlement);
    const last = items.at(-1);
    return { items, nextCursor: rows.length > limit && last ? historyCursor(last) : null };
  }
  async list(poolId: string | null, poolIds?: readonly string[]): Promise<Settlement[]> {
    if (poolIds?.length === 0) return [];
    let query = this.db.selectFrom('settlement_batches').selectAll();
    if (poolId !== null) query = query.where('pool_id', '=', poolId);
    if (poolIds !== undefined) query = query.where('pool_id', 'in', poolIds);
    return (await query.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(LIST_LIMIT).execute()).map(
      toSettlement,
    );
  }
  async automaticPools(poolIds?: readonly string[]): Promise<string[]> {
    if (poolIds?.length === 0) return [];
    const pools = poolIds === undefined ? sql`true` : sql`q.pool_id IN (${sql.join(poolIds)})`;
    // Claim also expires ready and blocked requests in disabled or deferred queues.
    // Keep that maintenance work eligible; claim still owns FIFO and batch selection.
    const result = await sql<{ pool_id: string }>`SELECT DISTINCT q.pool_id FROM pool_request_queues q
      JOIN pools p ON p.pool_id=q.pool_id WHERE q.automatic_enabled AND p.paused_at IS NULL AND ${pools}
        AND EXISTS (SELECT 1 FROM requests r WHERE r.terms->>'poolId'=q.pool_id AND r.status IN ('READY','BLOCKED'))
      ORDER BY q.pool_id`.execute(this.db);
    return result.rows.map((row) => row.pool_id);
  }
  async isPaused(poolId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('pools')
      .select('paused_at')
      .where('pool_id', '=', poolId)
      .executeTakeFirstOrThrow();
    return row.paused_at !== null;
  }
  async pending(): Promise<Pending[]> {
    const rows = await this.db
      .selectFrom('settlement_batches')
      .selectAll()
      .where('status', 'in', ACTIVE_BATCH_STATUSES)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return Promise.all(rows.map((row) => this.readPending(this.db, row)));
  }
  async claim(
    poolId: string,
    id: string,
    trigger: Trigger,
    snapshot: Snapshot,
    clock: () => bigint,
    intent: Selection | null = null,
  ): Promise<Pending | undefined> {
    try {
      return await this.db.transaction().execute(async (trx) => {
        const state = await this.lockQueue(trx, poolId);
        if (await this.findIntent(poolId, id, intent, trx)) return undefined;
        if (state.pausedAt !== null) {
          if (trigger === 'MANUAL') throw new PoolPaused();
          return undefined;
        }
        if (state.activeId !== null) {
          if (trigger === 'MANUAL') throw new Conflict('This pool already has a settlement in flight', BATCH_IN_FLIGHT);
          return undefined;
        }
        const now = clock();
        await this.expireReady(trx, poolId, now);
        const blocked =
          trigger === 'AUTOMATIC'
            ? await trx
                .selectFrom('pool_request_queues')
                .select('family')
                .where('pool_id', '=', poolId)
                .where('blocked_version', '=', snapshot.version)
                .execute()
            : [];
        const requests =
          intent === null
            ? select(
                await this.queue(poolId, trx),
                state.policies,
                state.lastProcessedFamily,
                new Set(blocked.map((row) => row.family)),
                trigger === 'AUTOMATIC',
              )
            : await this.selected(trx, poolId, familyPolicy(state, intent.type), snapshot, intent);
        const [first] = requests;
        if (!first) return undefined;
        const policy = familyPolicy(state, first.type);
        const limit = this.policyLimit(policy);
        if (limit !== null) throw new Conflict(limit, 'POLICY_LIMIT_EXCEEDED');
        const refs = requests.map(reference);
        const at = instantText(now);
        await trx
          .insertInto('settlement_batches')
          .values({
            id,
            pool_id: poolId,
            trigger,
            status: 'PREPARING',
            requests: jsonText(refs),
            policy_version: policy.version,
            command_id: id,
            begin_offset: snapshot.ledgerOffset,
            state_version: snapshot.version,
            reserves_before: jsonText(snapshot.reserves),
            created_at: at,
            updated_at: at,
            retry_of: intent?.retryOf ?? null,
            selection: intent === null ? null : jsonText(intent),
          })
          .execute();
        await sql`UPDATE requests r SET status='SETTLING',settlement_id=${id},error_code=NULL,error=NULL,updated_at=${at}::timestamptz
          FROM jsonb_to_recordset(${jsonText(refs)}::jsonb) AS selected(type text,"requestId" uuid)
          WHERE r.id=selected."requestId" AND r.family=selected.type AND r.status IN ('READY','BLOCKED')`.execute(trx);
        await sql`UPDATE pool_queues SET active_settlement_id=${id},last_processed_family=${first.type},updated_at=${at}::timestamptz
          WHERE pool_id=${poolId}`.execute(trx);
        return this.pendingOf(trx, id);
      });
    } catch (error) {
      if (!isUniqueViolation(error) || !(await this.findIntent(poolId, id, intent))) throw error;
      return undefined;
    }
  }
  async queue(poolId: string, db: Executor = this.db): Promise<QueueRequest[]> {
    const { rows } = await sql<RequestRow>`SELECT * FROM requests WHERE terms->>'poolId'=${poolId} AND (
      arrival_sequence IS NOT NULL AND (status IN ('SUBMITTING','UNRESOLVED','READY','BLOCKED','SETTLING','CANCELLING')
        OR family='swap' AND status IN ('WITHDRAWING','WITHDRAWAL_UNRESOLVED')
        OR family IN ('deposit','withdraw') AND status IN ('RECOVERING','RECOVERY_UNRESOLVED'))
      OR status='EXPIRED' AND deferred_at IS NOT NULL)`.execute(db);
    return rows.map(queued).sort(queueOrder);
  }
  async pendingOf(db: Executor, id: string): Promise<Pending> {
    const row = await db.selectFrom('settlement_batches').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    return this.readPending(db, row);
  }
  /**
   * Stops this batch before the blocked request and releases its remaining settlement reservations.
   * The blocked request becomes BLOCKED or EXPIRED, or gets a cancellation reservation. An empty
   * prefix rejects the batch.
   */
  async keepPrefix(
    id: string,
    kept: readonly RequestRef[],
    blocked: RequestRef,
    code: string,
    reason: string,
    stateVersion: string,
    now: bigint,
  ): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const { batch } = await this.lockBatch(trx, id);
      if (batch.status !== 'PREPARING') return false;
      const index = batch.requests.findIndex((ref) => sameRef(ref, blocked));
      if (index < 0 || !sameRefs(batch.requests.slice(0, index), kept)) return false;
      await this.rejectRequests(trx, batch, batch.requests.slice(index), blocked, code, reason, stateVersion, now);
      if (kept.length === 0) await this.finishAttempt(trx, batch, 'REJECTED', code, reason, now);
      else
        await trx
          .updateTable('settlement_batches')
          .set({ requests: jsonText(kept), updated_at: instantText(now) })
          .where('id', '=', id)
          .execute();
      return true;
    });
  }
  async rejectPreparation(
    id: string,
    blocked: RequestRef,
    code: string,
    reason: string,
    stateVersion: string,
    now: bigint,
  ): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const { batch } = await this.lockBatch(trx, id);
      if (batch.status !== 'PREPARING') return;
      await this.rejectRequests(trx, batch, batch.requests, blocked, code, reason, stateVersion, now);
      await this.finishAttempt(trx, batch, 'REJECTED', code, reason, now);
    });
  }
  async cancelPreparation(id: string, code: string, reason: string | null, now: bigint): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const { batch } = await this.lockBatch(trx, id);
      if (batch.status !== 'PREPARING') return;
      await this.release(trx, batch, batch.requests, null, null, null, now);
      await this.finishAttempt(trx, batch, 'CANCELLED', code, reason, now);
    });
  }
  /** Persists dispatch authorization before ledger submission, under the policy and pause lock. */
  async authorizeDispatch(
    id: string,
    fills: readonly Fill[],
    snapshot: Snapshot,
    clock: () => bigint,
  ): Promise<Pending | undefined> {
    return this.db.transaction().execute(async (trx) => {
      const { batch, row, state } = await this.lockBatch(trx, id);
      const [first] = batch.requests;
      if (batch.status !== 'PREPARING' || !first) return undefined;
      const policy = familyPolicy(state, first.type);
      const cancel = async (code: string, reason: string) => {
        const now = clock();
        await this.release(trx, batch, batch.requests, null, null, null, now);
        await this.finishAttempt(trx, batch, 'CANCELLED', code, reason, now);
        return undefined;
      };
      if (state.pausedAt !== null) {
        const error = new PoolPaused();
        return cancel(error.code, error.message);
      }
      const limit = this.policyLimit(policy);
      if (limit !== null) return cancel('POLICY_LIMIT_EXCEEDED', limit);
      if (batch.trigger === 'AUTOMATIC' && (!policy.automaticEnabled || policy.version !== batch.policyVersion))
        return cancel(POLICY_CHANGED, 'Automatic policy changed before dispatch');
      if (!sameRefs(batch.requests, fills.map(fillRef))) return undefined;
      const pending = await this.readPending(trx, row);
      const intent = pending.selection;
      if (intent !== null && (intent.stateVersion !== snapshot.version || intent.policyVersion !== policy.version))
        return cancel(
          intent.stateVersion !== snapshot.version ? POOL_CHANGED : POLICY_CHANGED,
          'The preview changed before dispatch. Refresh it before trying again.',
        );
      const now = clock();
      if (pending.requests.some((request) => epochNanos(settlementDeadlineOf(request)) <= now))
        return cancel('DEADLINE_PASSED', 'A request expired before dispatch');
      const submitted = await trx
        .updateTable('settlement_batches')
        .set({
          status: 'SUBMITTING',
          fills: jsonText(fills),
          reserves_before: jsonText(snapshot.reserves),
          state_version: snapshot.version,
          begin_offset: snapshot.ledgerOffset,
          updated_at: instantText(now),
        })
        .where('id', '=', id)
        .where('status', '=', 'PREPARING')
        .returningAll()
        .executeTakeFirstOrThrow();
      return this.readPending(trx, submitted);
    });
  }
  async unresolved(id: string, now: bigint): Promise<void> {
    await markUnresolved(this.db, id, now, ['SUBMITTING']);
  }
  async beginRecovery(id: string, now: bigint): Promise<boolean> {
    return (await markUnresolved(this.db, id, now, ['SUBMITTING', 'UNRESOLVED'])) === 1n;
  }
  async rejectSubmission(id: string, code: string, reason: string, now: bigint, blocked?: RequestRef): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const { batch, row } = await this.lockBatch(trx, id);
      const [first] = batch.requests;
      // A late first-attempt refusal cannot exclude an already authorized recovery replay.
      if (batch.status !== 'SUBMITTING' || !first) return;
      await this.rejectRequests(
        trx,
        batch,
        batch.requests,
        blocked ?? first,
        code,
        reason,
        row.state_version,
        now,
        blocked !== undefined,
      );
      await this.finishAttempt(trx, batch, 'REJECTED', code, reason, now);
    });
  }
  private async rejectRequests(
    trx: Executor,
    batch: Settlement,
    refs: readonly RequestRef[],
    blocked: RequestRef,
    code: string,
    reason: string,
    version: string,
    now: bigint,
    reserve = true,
  ): Promise<void> {
    if (reserve) await this.reserveCancellation(trx, batch.settlementId, blocked, code, now);
    await this.release(trx, batch, refs, blocked, code, reason, now);
    const first = batch.requests[0];
    const head = (await this.queue(batch.poolId, trx)).find(
      (request) => request.type === first?.type && !request.deferred,
    );
    if (first && head && sameRef(reference(head), first))
      await sql`UPDATE pool_request_queues SET blocked_version=${version},updated_at=${instantText(now)}::timestamptz
        WHERE pool_id=${batch.poolId} AND family=${first.type}`.execute(trx);
  }
  private async reserveCancellation(
    trx: Executor,
    batchId: string,
    blocked: RequestRef,
    code: string,
    now: bigint,
  ): Promise<void> {
    const reason = cancellationReason(code, blocked.type);
    if (!reason) return;
    const pending = await this.pendingOf(trx, batchId);
    const request = pending.requests.find((request) => sameRef(reference(request), blocked));
    if (!request) throw new Error('Cancellation request is outside the rejected batch');
    if (
      request.request.status !== 'SETTLING' ||
      (reason !== OPERATOR_CHANGED && epochNanos(settlementDeadlineOf(request)) <= now)
    )
      return;
    await this.reserveRequestCancellation(trx, request, reason, now);
  }
  private async reserveRequestCancellation(
    trx: Executor,
    request: QueueRequest,
    reason: CancellationIntent['reason'],
    now: bigint,
  ): Promise<void> {
    const ids = request.request.allocationCids;
    const expected = request.type === 'swap' ? 2 : 3;
    if (ids.length !== expected || new Set(ids).size !== expected)
      throw new Error('Incomplete cancellation allocations');
    const preparation = await trx
      .selectFrom('request_preparations')
      .select('begin_offset')
      .where('request_id', '=', reference(request).requestId)
      .where('action', '=', 'SUBMIT')
      .executeTakeFirstOrThrow();
    const intent: CancellationIntent = {
      commandId: randomUUID(),
      beginOffset: present(preparation.begin_offset, 'request submission offset'),
      reason,
      status: 'PREPARING',
    };
    await trx
      .updateTable('requests')
      .set({ status: 'CANCELLING', settlement_id: null, cancellation: jsonText(intent), updated_at: instantText(now) })
      .where('id', '=', reference(request).requestId)
      .where('family', '=', request.type)
      .where('status', '=', request.request.status)
      .execute();
  }
  async operatorChanges(poolIds?: readonly string[]): Promise<{ poolId: string; previousOperator: string }[]> {
    if (poolIds?.length === 0) return [];
    let query = this.db
      .selectFrom('pools')
      .select(['pool_id', 'operator_change_from'])
      .where('operator_change_from', 'is not', null);
    if (poolIds !== undefined) query = query.where('pool_id', 'in', poolIds);
    const rows = await query.execute();
    return rows.map((row) => ({
      poolId: row.pool_id,
      previousOperator: present(row.operator_change_from, 'previous operator'),
    }));
  }
  /** Late funding confirmations join the same cancellation flow while the pool stays paused. */
  async cancelForOperatorChange(poolId: string, previousOperator: string, now: bigint): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const state = await this.lockQueue(trx, poolId);
      if (state.pausedAt === null) throw new Conflict('Pause the pool before changing its operator');
      const pool = await trx
        .selectFrom('pools')
        .select('operator_change_from')
        .where('pool_id', '=', poolId)
        .executeTakeFirstOrThrow();
      if (pool.operator_change_from !== previousOperator) return;
      const ready = await trx
        .selectFrom('requests')
        .selectAll()
        .where(sql<string>`terms->>'poolId'`, '=', poolId)
        .where('status', 'in', ['READY', 'BLOCKED', 'EXPIRED'])
        .execute();
      for (const row of ready) await this.reserveRequestCancellation(trx, queued(row), OPERATOR_CHANGED, now);
      const pending = await trx
        .selectFrom('requests')
        .select('id')
        .where(sql<string>`terms->>'poolId'`, '=', poolId)
        .where('status', 'in', [...PENDING_STATUSES, 'READY', 'BLOCKED', 'SETTLING', 'EXPIRED'])
        .limit(1)
        .executeTakeFirst();
      if (pending || state.activeId !== null) return;
      await trx.updateTable('pools').set({ operator_change_from: null }).where('pool_id', '=', poolId).execute();
    });
  }
  async pendingCancellations(): Promise<PendingCancellation[]> {
    const rows = await this.db.selectFrom('requests').selectAll().where('status', '=', 'CANCELLING').execute();
    return rows.map((row) => ({ request: queued(row), intent: this.readCancellation(row.cancellation) }));
  }
  private readCancellation(value: string | null): CancellationIntent {
    return stored('cancellation intent', present(value, 'cancellation intent'), (fields) =>
      Value.Decode(CancellationIntent, fields),
    );
  }
  /** Recovery fences the first dispatch by persisting UNRESOLVED before replay. */
  async beginCancellation(pending: PendingCancellation): Promise<PendingCancellation | undefined> {
    return this.db.transaction().execute(async (trx) => {
      await this.lockQueue(trx, poolIdOf(pending.request));
      const row = await trx
        .selectFrom('requests')
        .select(['status', 'cancellation'])
        .where('id', '=', reference(pending.request).requestId)
        .where('family', '=', pending.request.type)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (row.status !== 'CANCELLING') return undefined;
      const intent = this.readCancellation(row.cancellation);
      if (intent.commandId !== pending.intent.commandId) return undefined;
      const next: CancellationIntent = {
        ...intent,
        status: intent.status === 'PREPARING' ? 'SUBMITTING' : 'UNRESOLVED',
      };
      await trx
        .updateTable('requests')
        .set({ cancellation: jsonText(next) })
        .where('id', '=', reference(pending.request).requestId)
        .where('family', '=', pending.request.type)
        .execute();
      return { ...pending, intent: next };
    });
  }
  /** Every cancellation write uses the pool lock and the exact family/command/status reservation. */
  private async cancellationChange(
    pending: PendingCancellation,
    from: readonly string[],
    changes: UpdateObject<Database, 'requests'>,
    dispatchOnly = false,
    clearAt: string | null = null,
  ): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const poolId = poolIdOf(pending.request);
      await this.lockQueue(trx, poolId);
      let update = trx
        .updateTable('requests')
        .set(changes)
        .where('id', '=', reference(pending.request).requestId)
        .where('family', '=', pending.request.type)
        .where('status', 'in', from)
        .where(sql<string>`cancellation->>'commandId'`, '=', pending.intent.commandId);
      if (dispatchOnly) update = update.where(sql<string>`cancellation->>'status'`, '=', 'SUBMITTING');
      const changed = await update.executeTakeFirst();
      if (changed.numUpdatedRows === 1n && clearAt !== null)
        await this.clearFamily(trx, poolId, pending.request.type, clearAt);
    });
  }
  async confirmCancellation(pending: PendingCancellation, confirmation: CancellationConfirmation): Promise<void> {
    await this.cancellationChange(
      pending,
      ['CANCELLING', 'WITHDRAWING', 'WITHDRAWAL_UNRESOLVED', 'RECOVERING', 'RECOVERY_UNRESOLVED', 'EXPIRED'],
      {
        status: confirmation.status,
        cancellation: null,
        update_id: confirmation.updateId,
        updated_at: sql`GREATEST(created_at,updated_at,clock_timestamp())`,
        error_code: confirmation.cancellationReason,
        error:
          confirmation.cancellationReason === null
            ? null
            : confirmation.cancellationReason === OPERATOR_CHANGED
              ? 'The operator changed and the request allocations were released.'
              : 'Venue rejected this request and released its allocations.',
      },
      false,
      confirmation.confirmedAt,
    );
  }
  async retryCancellation(pending: PendingCancellation, now: bigint): Promise<void> {
    const intent: CancellationIntent = { ...pending.intent, commandId: randomUUID(), status: 'PREPARING' };
    await this.cancellationChange(pending, ['CANCELLING'], {
      cancellation: jsonText(intent),
      updated_at: instantText(now),
    });
  }
  async failCancellation(pending: PendingCancellation, code: string, message: string, now: bigint): Promise<void> {
    await this.cancellationChange(
      pending,
      ['CANCELLING'],
      {
        status: epochNanos(settlementDeadlineOf(pending.request)) <= now ? 'EXPIRED' : 'BLOCKED',
        cancellation: null,
        error_code: code,
        error: message,
        updated_at: instantText(now),
      },
      code !== CANCELLATION_NOT_PREPARED,
    );
  }
  /**
   * Rejects a batch proven unable to commit, returning its SETTLING requests to READY or EXPIRED.
   * An operator change first reserves their cancellation. WITHDRAWN or RECOVERED requires allocation
   * release evidence.
   */
  async excludeSubmission(id: string, code: string, reason: string, now: bigint): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const { batch } = await this.lockBatch(trx, id);
      if (batch.status !== 'SUBMITTING' && batch.status !== 'UNRESOLVED') return;
      if (code === OPERATOR_CHANGED)
        for (const ref of batch.requests) await this.reserveCancellation(trx, id, ref, code, now);
      await this.release(trx, batch, batch.requests, null, null, null, now);
      await this.finishAttempt(trx, batch, 'REJECTED', code, reason, now);
      await this.clearFamily(trx, batch.poolId, batch.requests[0]?.type, instantText(now));
    });
  }
  async confirm(id: string, confirmation: Confirmation): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const { batch } = await this.lockBatch(trx, id);
      if (batch.status === 'CONFIRMED') return;
      if (batch.status !== 'SUBMITTING' && batch.status !== 'UNRESOLVED')
        throw new Error('Settlement confirmation has no authorized submission');
      if (!sameRefs(batch.requests, confirmation.fills.map(fillRef)))
        throw new Error('Settlement confirmation does not match the frozen batch');
      const at = confirmation.confirmedAt;
      await trx
        .updateTable('settlement_batches')
        .set({
          status: 'CONFIRMED',
          fills: jsonText(confirmation.fills),
          reserves_before: jsonText(confirmation.before),
          reserves_after: jsonText(confirmation.after),
          update_id: confirmation.updateId,
          error_code: null,
          error: null,
          // Market history uses the batch timestamp as the ledger event time, including late confirmations.
          updated_at: at,
        })
        .where('id', '=', id)
        .execute();
      await this.confirmRequests(trx, confirmation.fills, id, confirmation.updateId);
      await this.clearFamily(trx, batch.poolId, batch.requests[0]?.type, instantText(epochNanos(at)));
      await sql`UPDATE pool_queues SET active_settlement_id=NULL,updated_at=${at}::timestamptz
        WHERE pool_id=${batch.poolId} AND active_settlement_id=${id}`.execute(trx);
    });
  }
  async monitoring(poolId: string, snapshot: Snapshot, now: bigint): Promise<MonitoredQueue> {
    return this.db.transaction().execute(async (trx) => {
      const state = await this.lockQueue(trx, poolId);
      await this.expireReady(trx, poolId, now);
      const requests = await this.queue(poolId, trx);
      const blocked = requests.find((request) => !request.deferred && request.request.status === 'BLOCKED');
      return {
        poolId,
        requests,
        policies: state.policies,
        readyCount: requests.filter((request) => !request.deferred && request.request.status === 'READY').length,
        pendingCount: requests.filter((request) => PENDING_STATUSES.has(request.request.status)).length,
        blockedRequest: blocked ? reference(blocked) : null,
        blockedReason: blocked?.request.error ?? null,
        oldestSubmittedAt: earliest(requests.flatMap((request) => request.request.submittedAt ?? [])),
        nearestDeadline: earliest(requests.map(settlementDeadlineOf)),
        activeSettlement: state.activeId === null ? null : await this.get(state.activeId, trx),
        pool: { ...snapshot, paused: state.pausedAt !== null, pausedAt: state.pausedAt },
      };
    });
  }
  private policyLimit(policy: Policy): string | null {
    return policy.batchSize > this.maxBatchSize
      ? `Saved batch size ${String(policy.batchSize)} exceeds the current maximum ${String(this.maxBatchSize)}. ` +
          "Update this queue's settlement policy before dispatching."
      : null;
  }
  private async lockQueue(trx: Executor, poolId: string): Promise<QueueState> {
    const pausedAt = await lockPool(trx, poolId);
    await sql`INSERT INTO pool_queues(pool_id) SELECT pool_id FROM pools WHERE pool_id=${poolId} ON CONFLICT DO NOTHING`.execute(
      trx,
    );
    const queue = await trx
      .selectFrom('pool_queues')
      .select(['active_settlement_id', 'last_processed_family'])
      .where('pool_id', '=', poolId)
      .forUpdate()
      .executeTakeFirst();
    if (!queue) throw new NotFound();
    await sql`INSERT INTO pool_request_queues(pool_id,family,batch_size)
      SELECT ${poolId},family,${initialBatchSize(this.maxBatchSize)} FROM unnest(${FAMILIES}::text[]) AS family ON CONFLICT DO NOTHING`.execute(
      trx,
    );
    const policies = await trx
      .selectFrom('pool_request_queues')
      .selectAll()
      .where('pool_id', '=', poolId)
      .orderBy('family')
      .execute();
    return {
      pausedAt,
      activeId: queue.active_settlement_id,
      lastProcessedFamily: queue.last_processed_family,
      policies: policies.map((row) => ({
        poolId: row.pool_id,
        type: row.family,
        automaticEnabled: row.automatic_enabled,
        batchSize: row.batch_size,
        maxBatchSize: this.maxBatchSize,
        version: row.policy_version,
        updatedAt: isoInstant(row.updated_at),
      })),
    };
  }
  private async lockBatch(trx: Executor, id: string) {
    const batch = await this.get(id, trx);
    const state = await this.lockQueue(trx, batch.poolId);
    const row = await trx
      .selectFrom('settlement_batches')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    return { batch: toSettlement(row), row, state };
  }
  /** Expires this pool's READY and BLOCKED requests with elapsed deadlines, clearing their family blocks. */
  private async expireReady(trx: Executor, poolId: string, now: bigint): Promise<void> {
    const at = instantText(now);
    await sql`WITH expired AS (UPDATE requests SET status='EXPIRED',error_code='DEADLINE_PASSED',error=${EXPIRY_REASON},updated_at=${at}::timestamptz
      WHERE terms->>'poolId'=${poolId} AND status IN ('READY','BLOCKED')
        AND (terms->>'settlementDeadline')::timestamptz<=${at}::timestamptz RETURNING family)
      UPDATE pool_request_queues SET blocked_version=NULL,updated_at=${at}::timestamptz
        WHERE pool_id=${poolId} AND family IN (SELECT family FROM expired)`.execute(trx);
  }
  private async clearFamily(trx: Executor, poolId: string, family: Family | undefined, at: string): Promise<void> {
    if (family === undefined) return;
    await sql`UPDATE pool_request_queues SET blocked_version=NULL,updated_at=${at}::timestamptz WHERE pool_id=${poolId} AND family=${family}`.execute(
      trx,
    );
  }
  /** Release only this batch's SETTLING reservations, using each complete family/id reference. */
  private async release(
    trx: Executor,
    batch: Settlement,
    refs: readonly RequestRef[],
    blocked: RequestRef | null,
    code: string | null,
    reason: string | null,
    now: bigint,
  ): Promise<void> {
    const at = instantText(now);
    await sql`UPDATE requests r SET
      status=CASE WHEN (terms->>'settlementDeadline')::timestamptz<=${at}::timestamptz THEN 'EXPIRED'
        WHEN r.id=${blocked?.requestId ?? null}::uuid THEN 'BLOCKED' ELSE 'READY' END,
      error_code=CASE WHEN (terms->>'settlementDeadline')::timestamptz<=${at}::timestamptz THEN 'DEADLINE_PASSED'
        WHEN r.id=${blocked?.requestId ?? null}::uuid THEN ${code}::text ELSE NULL END,
      error=CASE WHEN (terms->>'settlementDeadline')::timestamptz<=${at}::timestamptz THEN ${RELEASE_EXPIRY_REASON}
        WHEN r.id=${blocked?.requestId ?? null}::uuid THEN ${reason}::text ELSE NULL END,
      settlement_id=NULL,updated_at=${at}::timestamptz
      FROM jsonb_to_recordset(${jsonText(refs)}::jsonb) AS selected(type text,"requestId" uuid)
      WHERE r.id=selected."requestId" AND r.family=selected.type AND r.settlement_id=${batch.settlementId} AND r.status='SETTLING'`.execute(
      trx,
    );
  }
  private async finishAttempt(
    trx: Executor,
    batch: Settlement,
    status: SettlementStatus,
    code: string | null,
    reason: string | null,
    now: bigint,
  ): Promise<void> {
    const at = instantText(now);
    await sql`UPDATE settlement_batches SET status=${status},error_code=${code},error=${reason},updated_at=${at}::timestamptz WHERE id=${batch.settlementId}`.execute(
      trx,
    );
    await sql`UPDATE pool_queues SET active_settlement_id=NULL,updated_at=${at}::timestamptz
      WHERE pool_id=${batch.poolId} AND active_settlement_id=${batch.settlementId}`.execute(trx);
  }
  /** Loads batch requests in one query, restoring reference order and rejecting missing or mismatched rows. */
  private async readPending(db: Executor, row: BatchRow): Promise<Pending> {
    const settlement = toSettlement(row);
    const { rows } = await sql<RequestRow>`SELECT r.* FROM requests r
      JOIN jsonb_to_recordset(${jsonText(settlement.requests)}::jsonb) AS selected(type text,"requestId" uuid)
        ON r.id=selected."requestId" AND r.family=selected.type`.execute(db);
    const requestsById = new Map(rows.map((row) => [row.id, queued(row)]));
    const requests = settlement.requests.map((ref) => {
      const request = requestsById.get(ref.requestId);
      if (!request || !sameRef(reference(request), ref))
        throw new Error('Stored settlement request is missing or mismatched');
      return request;
    });
    return {
      settlement,
      requests,
      commandId: row.command_id,
      beginOffset: row.begin_offset,
      stateVersion: row.state_version,
      selection: row.selection === null ? null : stored('settlement selection', row.selection, readSelection),
    };
  }
  private async findRequest(db: Executor, ref: RequestRef): Promise<QueueRequest | undefined> {
    const row = await db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', ref.requestId)
      .where('family', '=', ref.type)
      .executeTakeFirst();
    return row ? queued(row) : undefined;
  }
  /** Applies every confirmed fill atomically, rejecting conflicting request states or membership. */
  private async confirmRequests(
    trx: Executor,
    fills: readonly Fill[],
    settlementId: string,
    updateId: string,
  ): Promise<void> {
    const results = fills.map((fill) => ({
      id: fill.requestId,
      family: fill.type,
      amount_out: fill.type === 'swap' ? fill.amountOut : null,
      result: fill.type === 'swap' ? null : liquidityResult(fill),
    }));
    const confirmed = await sql`UPDATE requests r SET status='SETTLED',
      amount_out=CASE WHEN evidence.family='swap' THEN evidence.amount_out ELSE r.amount_out END,
      result=CASE WHEN evidence.family='swap' THEN r.result ELSE evidence.result END,
      update_id=${updateId},error_code=NULL,error=NULL,
      updated_at=CASE WHEN r.status='SETTLED' AND r.update_id=${updateId} THEN r.updated_at
        ELSE GREATEST(r.created_at,r.updated_at,clock_timestamp()) END
      FROM jsonb_to_recordset(${jsonText(results)}::jsonb) AS evidence(id uuid,family text,amount_out text,result jsonb)
      WHERE r.id=evidence.id AND r.family=evidence.family AND r.settlement_id=${settlementId}
        AND (r.status IN ('SETTLING','EXPIRED','SETTLED')
          OR r.family='swap' AND r.status IN ('WITHDRAWING','WITHDRAWAL_UNRESOLVED')
          OR r.family IN ('deposit','withdraw') AND r.status IN ('RECOVERING','RECOVERY_UNRESOLVED'))`.execute(trx);
    if (confirmed.numAffectedRows !== BigInt(fills.length)) throw new Error('Conflicting terminal request evidence');
  }
}
/** The liquidity request result of a deposit or withdrawal fill. */
function liquidityResult(fill: Exclude<Fill, { type: 'swap' }>) {
  return fill.type === 'deposit'
    ? {
        actualBaseIn: fill.actualBaseIn,
        actualQuoteIn: fill.actualQuoteIn,
        actualBaseRefund: fill.actualBaseRefund,
        actualQuoteRefund: fill.actualQuoteRefund,
        actualLpOut: fill.actualLpOut,
      }
    : { actualLpBurned: fill.actualLpBurned, actualBaseOut: fill.actualBaseOut, actualQuoteOut: fill.actualQuoteOut };
}
async function markUnresolved(
  db: Executor,
  id: string,
  now: bigint,
  from: readonly SettlementStatus[],
): Promise<bigint> {
  const result = await db
    .updateTable('settlement_batches')
    .set({
      status: 'UNRESOLVED',
      error_code: 'CONFIRMATION_PENDING',
      error: 'Settlement confirmation is pending',
      updated_at: instantText(now),
    })
    .where('id', '=', id)
    .where('status', 'in', from)
    .executeTakeFirst();
  return result.numUpdatedRows;
}
