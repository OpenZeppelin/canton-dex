/**
 * Coordinates settlement batches and their recovery.
 *
 * @remarks
 * SettlementStore reserves requests under the pool lock. PREPARING batches rerun preflight
 * before dispatch. Recovery of submitted batches keeps their membership and reuses any stored
 * command.
 *
 * @packageDocumentation
 */
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { requireRole, type Account } from '../iam/accounts.js';
import { isDepositTerms } from '../liquidity/model.js';
import type { WorkflowOperatorScope } from '../operations/scope.js';
import type { Family } from '../platform/families.js';
import { numericUnits } from '../platform/decimal.js';
import { AccessDenied, Conflict, NotFound, PoolPaused } from '../platform/errors.js';
import { clockNanos } from '../platform/time.js';
import {
  IDEMPOTENCY_CONFLICT,
  reference,
  requireFamily,
  sameRef,
  sameRefs,
  SETTLEABLE_HEALTH,
  fillRef,
  type Fill,
  type History,
  type Monitoring,
  type Pending,
  type Policy,
  type Preview,
  type QueueRequest,
  type RequestRef,
  type RunInput,
  type Settlement,
  type SettlementStatus,
  type Snapshot,
  type UpdatePolicy,
} from './model.js';
import {
  RequestBlocked,
  SettlementExcluded,
  SettlementRejected,
  type SettlementLedger,
  type SettlementProgress,
} from './ports.js';
import { prefix } from './selection.js';

function samePool(batch: Settlement, poolId: string): Settlement {
  if (batch.poolId !== poolId) {
    throw new Conflict('This settlement key belongs to another pool', IDEMPOTENCY_CONFLICT);
  }
  return batch;
}

function requireReady(snapshot: Snapshot): void {
  if (!SETTLEABLE_HEALTH.has(snapshot.health)) {
    throw new Conflict(`Pool is not ready for settlement: ${snapshot.health}`, 'POOL_NOT_READY');
  }
}

function requireOutput(actual: string, minimum: string, request: RequestRef): void {
  const amount = numericUnits(actual);
  if (amount <= 0n || amount < numericUnits(minimum)) {
    throw new RequestBlocked(request, 'MIN_OUT', 'Minimum output cannot be met');
  }
}

/** The preflight fills match the batch in order, and each one still meets its signed minimum. */
function validateFills(requests: readonly QueueRequest[], fills: readonly Fill[]): void {
  if (!sameRefs(requests.map(reference), fills.map(fillRef))) {
    throw new Error('Preflight outputs do not match the selected requests');
  }
  requests.forEach((queued, index) => {
    const fill = fills[index];
    const ref = reference(queued);
    if (fill?.type === 'swap' && queued.type === 'swap') {
      requireOutput(fill.amountOut, queued.request.minOut, ref);
    } else if (fill?.type === 'deposit' && queued.type === 'deposit' && isDepositTerms(queued.request.terms)) {
      requireOutput(fill.actualLpOut, queued.request.terms.minLpOut, ref);
    } else if (fill?.type === 'withdraw' && queued.type === 'withdraw' && !isDepositTerms(queued.request.terms)) {
      const terms = queued.request.terms;
      requireOutput(fill.actualBaseOut, terms.minBaseOut, ref);
      requireOutput(fill.actualQuoteOut, terms.minQuoteOut, ref);
      if (numericUnits(fill.actualLpBurned) !== numericUnits(terms.lpAmount)) {
        throw new Error('Preflight burn differs from the signed LP amount');
      }
    } else {
      throw new Error('Preflight fill kind differs from its request');
    }
  });
}

/**
 * Provides operator settlement controls and automatic runs. Dispatch authorization is persisted
 * before ledger submission; recovery resolves unknown outcomes for the frozen batch.
 */
export class SettlementWorkflow {
  constructor(
    private readonly store: SettlementProgress,
    private readonly ledger: SettlementLedger,
    private readonly log: Pick<FastifyBaseLogger, 'warn'>,
    private readonly clock: () => bigint = clockNanos,
    private readonly scope?: WorkflowOperatorScope,
  ) {}

  async policy(poolId: string, family: Family, caller: Account): Promise<Policy> {
    requireRole(caller, 'OPERATOR');
    await this.requirePool(poolId);
    return this.store.policy(poolId, family);
  }

  async updatePolicy(poolId: string, family: Family, input: UpdatePolicy, caller: Account): Promise<Policy> {
    requireRole(caller, 'OPERATOR');
    await this.requirePool(poolId);
    return this.store.updatePolicy(poolId, family, input, this.clock());
  }

  async run(poolId: string, input: RunInput, caller: Account): Promise<Settlement> {
    requireRole(caller, 'OPERATOR');
    await this.requirePool(poolId);
    const existing = await this.store.findIntent(poolId, input.idempotencyKey, input.selection);
    if (existing) return samePool(existing, poolId);
    const snapshot = await this.ledger.snapshot(poolId);
    requireReady(snapshot);
    const claimed = await this.store.claim(
      poolId,
      input.idempotencyKey,
      'MANUAL',
      snapshot,
      this.clock,
      input.selection,
    );
    if (claimed) await this.prepare(claimed, snapshot);
    const batch = await this.store.find(input.idempotencyKey);
    if (!batch) throw new Conflict('There is no eligible FIFO prefix to settle', 'QUEUE_NOT_READY');
    return samePool(batch, poolId);
  }

  async get(id: string, caller: Account): Promise<Settlement> {
    requireRole(caller, 'OPERATOR');
    const batch = await this.store.get(id);
    if (this.scope && !(await this.scope.poolIds()).includes(batch.poolId)) throw new NotFound();
    return batch;
  }

  async list(poolId: string | null, caller: Account): Promise<Settlement[]> {
    requireRole(caller, 'OPERATOR');
    return this.store.list(poolId, await this.scope?.poolIds());
  }

  /** Reports persisted blockers, or evaluates the current eligible FIFO prefixes without dispatching. */
  async monitoring(poolId: string, caller: Account): Promise<Monitoring> {
    requireRole(caller, 'OPERATOR');
    await this.requirePool(poolId);
    const snapshot = await this.ledger.snapshot(poolId);
    const { requests, ...monitoring } = await this.store.monitoring(poolId, snapshot, this.clock());
    if (
      monitoring.blockedRequest !== null ||
      monitoring.activeSettlement !== null ||
      monitoring.pool.paused ||
      !SETTLEABLE_HEALTH.has(monitoring.pool.health)
    ) {
      return monitoring;
    }
    for (const policy of monitoring.policies) {
      const selected = prefix(
        requests.filter((queued) => queued.type === policy.type),
        policy.batchSize,
      );
      if (selected.length === 0) continue;
      const steps = await this.ledger.preview(snapshot, selected);
      if (
        !sameRefs(
          steps.map((step) => step.request),
          selected.map(reference),
        )
      ) {
        throw new Error('Preview differs from selected requests');
      }
      const blocked = steps.find((step) => step.status === 'BLOCKED');
      if (blocked) {
        return { ...monitoring, blockedRequest: blocked.request, blockedReason: blocked.error ?? blocked.errorCode };
      }
    }
    return monitoring;
  }

  async queue(poolId: string, caller: Account): Promise<QueueRequest[]> {
    requireRole(caller, 'OPERATOR');
    await this.requirePool(poolId);
    return this.store.queue(poolId);
  }

  async preview(
    poolId: string,
    family: string,
    retryOf: string | null,
    requestId: string | null,
    caller: Account,
  ): Promise<Preview> {
    requireRole(caller, 'OPERATOR');
    await this.requirePool(poolId);
    const type = requireFamily(family);
    const snapshot = await this.ledger.snapshot(poolId);
    requireReady(snapshot);
    const plan = await this.store.plan(poolId, type, retryOf, requestId, snapshot, this.clock());
    const pool = { ...snapshot, paused: plan.pausedAt !== null, pausedAt: plan.pausedAt };
    const steps = plan.requests.length === 0 ? [] : await this.ledger.preview(snapshot, plan.requests);
    if (
      !sameRefs(
        steps.map((step) => step.request),
        plan.selection.requests,
      )
    ) {
      throw new Error('Preview differs from selected requests');
    }
    const executable =
      !pool.paused &&
      plan.activeSettlementId === null &&
      steps.length > 0 &&
      steps.every((step) => step.status === 'VALID');
    return {
      selection: plan.selection,
      pool,
      steps,
      activeSettlementId: plan.activeSettlementId,
      executable,
    };
  }

  async setDeferred(poolId: string, request: RequestRef, deferred: boolean, caller: Account): Promise<void> {
    requireRole(caller, 'OPERATOR');
    await this.requirePool(poolId);
    await this.store.setDeferred(poolId, request, deferred, this.clock());
  }

  async history(
    poolId: string,
    type: Family | null,
    status: SettlementStatus | null,
    before: string | null,
    limit: number,
    caller: Account,
  ): Promise<History> {
    requireRole(caller, 'OPERATOR');
    await this.requirePool(poolId);
    return this.store.history(poolId, type, status, before, limit);
  }

  private async requirePool(poolId: string): Promise<void> {
    if (this.scope && !(await this.scope.poolIds()).includes(poolId)) {
      throw new AccessDenied('Only the current pool operator may administer its settlement');
    }
  }

  /** Recovery continues while automatic dispatch is disabled or the pool is paused. */
  async reconcile(): Promise<void> {
    for (const pending of await this.store.pending()) {
      const id = pending.settlement.settlementId;
      try {
        if (this.scope && !(await this.scope.ownsCommand(pending.commandId, 'batch', pending.settlement.poolId))) {
          continue;
        }
        if (pending.settlement.status === 'PREPARING') {
          if (await this.store.isPaused(pending.settlement.poolId)) {
            const error = new PoolPaused();
            await this.store.cancelPreparation(id, error.code, error.message, this.clock());
            continue;
          }
          await this.prepare(pending, await this.ledger.snapshot(pending.settlement.poolId));
        } else if (await this.store.beginRecovery(id, this.clock())) {
          const confirmation = await this.ledger.recover(pending);
          if (confirmation) await this.store.confirm(id, confirmation);
        }
      } catch (error) {
        if (error instanceof SettlementExcluded) {
          await this.store.excludeSubmission(id, error.code, error.message, this.clock());
        } else {
          this.log.warn({ err: error, settlement: id }, 'Settlement reconciliation failed');
        }
      }
    }
    const changes = await this.store.operatorChanges();
    if (changes.length === 0) return;
    const poolIds = await this.scope?.poolIds();
    for (const change of changes) {
      if (poolIds !== undefined && !poolIds.includes(change.poolId)) continue;
      try {
        if (!(await this.ledger.operatorChangeReady(change.poolId, change.previousOperator))) continue;
        await this.store.cancelForOperatorChange(change.poolId, change.previousOperator, this.clock());
      } catch (error) {
        this.log.warn({ err: error, pool: change.poolId }, 'Operator change reconciliation failed');
      }
    }
  }

  async automatic(): Promise<void> {
    const candidates = await this.store.automaticPools();
    if (candidates.length === 0) return;
    const poolIds = await this.scope?.poolIds();
    for (const poolId of candidates) {
      if (poolIds !== undefined && !poolIds.includes(poolId)) continue;
      try {
        const snapshot = await this.ledger.snapshot(poolId);
        if (snapshot.paused || !SETTLEABLE_HEALTH.has(snapshot.health)) continue;
        const pending = await this.store.claim(poolId, randomUUID(), 'AUTOMATIC', snapshot, this.clock);
        if (pending) await this.prepare(pending, snapshot);
      } catch (error) {
        this.log.warn({ err: error, pool: poolId }, 'Automatic settlement failed');
      }
    }
  }

  /**
   * Preflights the frozen batch and authorizes dispatch. A blocked request leaves the valid prefix
   * eligible to submit. Previewed selections and automatic swap batches reject the whole batch
   * on a blocked request.
   */
  private async prepare(pending: Pending, snapshot: Snapshot): Promise<void> {
    const id = pending.settlement.settlementId;
    if (snapshot.paused) {
      const error = new PoolPaused();
      await this.store.cancelPreparation(id, error.code, error.message, this.clock());
      return;
    }
    if (!SETTLEABLE_HEALTH.has(snapshot.health)) {
      await this.store.cancelPreparation(id, 'POOL_NOT_READY', snapshot.reason, this.clock());
      return;
    }
    try {
      let requests = pending.requests;
      while (requests.length > 0) {
        try {
          const fills = await this.ledger.preflight(snapshot, requests);
          validateFills(requests, fills);
          const authorized = await this.store.authorizeDispatch(id, fills, snapshot, this.clock);
          if (authorized) await this.submit(authorized);
          return;
        } catch (error) {
          if (!(error instanceof RequestBlocked)) throw error;
          const index = requests.findIndex((queued) => sameRef(reference(queued), error.request));
          if (index < 0) throw new Error('Preflight blocked a request outside this batch', { cause: error });
          const whole =
            pending.selection !== null || (pending.settlement.trigger === 'AUTOMATIC' && requests[0]?.type === 'swap');
          if (whole) {
            await this.store.rejectPreparation(
              id,
              error.request,
              error.code,
              error.message,
              snapshot.version,
              this.clock(),
            );
            return;
          }
          requests = requests.slice(0, index);
          const kept = await this.store.keepPrefix(
            id,
            requests.map(reference),
            error.request,
            error.code,
            error.message,
            snapshot.version,
            this.clock(),
          );
          if (!kept) return;
        }
      }
    } catch (error) {
      // PREPARING has sent nothing; the status check preserves batches already authorized for dispatch.
      await this.store.cancelPreparation(
        id,
        'PREFLIGHT_UNAVAILABLE',
        'Settlement preflight could not complete',
        this.clock(),
      );
      this.log.warn({ err: error, settlement: id }, 'Settlement preflight failed');
    }
  }

  private async submit(pending: Pending): Promise<void> {
    const id = pending.settlement.settlementId;
    try {
      await this.store.confirm(id, await this.ledger.submit(pending));
    } catch (error) {
      if (error instanceof SettlementExcluded) {
        await this.store.excludeSubmission(id, error.code, error.message, this.clock());
      } else if (error instanceof SettlementRejected) {
        let blocked: RequestBlocked | undefined;
        if (error.code === 'LEDGER_REJECTED') {
          try {
            const snapshot = await this.ledger.snapshot(pending.settlement.poolId);
            await this.ledger.preflight(snapshot, pending.requests);
          } catch (cause) {
            if (
              cause instanceof RequestBlocked &&
              pending.requests.some((queued) => sameRef(reference(queued), cause.request))
            ) {
              blocked = cause;
            }
          }
        }
        await this.store.rejectSubmission(
          id,
          blocked?.code ?? error.code,
          blocked?.message ?? error.message,
          this.clock(),
          blocked?.request,
        );
      } else {
        await this.store.unresolved(id, this.clock());
        this.log.warn({ err: error, settlement: id }, 'Settlement awaits confirmation');
      }
    }
  }
}
