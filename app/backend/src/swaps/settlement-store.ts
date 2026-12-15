import type { CancelReason } from '@canton-dex/shared';
import { sql, type InferResult } from 'kysely';
import type { Db, SwapSettlementResult } from '../platform/database.js';
import type { SettlementAttempt, SettlementStore } from '../settlements/settlement-engine.js';
import { insertSettlement, saveSettlementOffset, saveSettlementResult } from '../settlements/store.js';
import { loadVenueDvv } from '../venue/pools.js';
import { isPoolRunning } from '../venue/store.js';
import { findGrantRejection } from '../settlements/settlement-ledger.js';
import {
  loadSwapSettlementState,
  requireSettlementSwap,
  swapSettlementLedger,
  type SwapSettlementRequest,
} from './settlement-ledger.js';
import { decodeText, DEFERRED_SWAP_SKIPS, isSwapSettlementDeferred, loadSwapHistoryCursor } from './store.js';

const MAX_DEFERRED_PRICES = 3;

/** Per pool, the last waiting swap whose grant an idle pass checked, so the checks go through the queue in turn. */
const grantChecks = new Map<string, { ledgerOffset: string; nodeId: number }>();

type PoolState = Awaited<ReturnType<typeof loadSwapSettlementState>>;

const isDeadlineReached = (now: string) =>
  sql<boolean>`(r.terms->>'settlementDeadline')::timestamptz <= ${now}::timestamptz`;

/** The distinct pool states and configurations at which the pool skipped the swap. */
const countDeferredPrices = sql<number>`(
  select count(distinct (s.result->>'stateCid', s.result->>'configCid'))::integer from settlements as s
  where s.swap_input_allocation = r.input_allocation and s.result->>'outcome' = 'skipped'
)`;

/** A deferred swap waits while the pool keeps the state and configuration that skipped it, below the price limit. */
function isWaiting({ stateCid, configCid }: PoolState, now: string) {
  return sql<boolean>`coalesce(
    attempt.result->>'outcome' = 'skipped'
    and attempt.result->>'reason' in (${sql.join(DEFERRED_SWAP_SKIPS)})
    and (attempt.result->>'stateCid', attempt.result->>'configCid') = (${stateCid}, ${configCid})
    and not ${isDeadlineReached(now)}
    and ${countDeferredPrices} < ${MAX_DEFERRED_PRICES},
    false
  )`;
}

function selectSettlementQueue(db: Db) {
  return db
    .selectFrom('swap_requests as r')
    .leftJoin('settlements as attempt', 'attempt.command_id', 'r.settlement_id')
    .leftJoin('settlements as running', (join) =>
      join.onRef('running.pool_id', '=', 'r.pool_id').on('running.result', 'is', null),
    )
    .where(isPoolRunning('r'))
    .where((eb) =>
      eb.or([
        eb('r.settlement_id', '=', eb.ref('running.command_id')),
        eb.and([
          eb('running.command_id', 'is', null),
          eb('r.input_withdrawal_update_id', 'is', null),
          eb('r.output_withdrawal_update_id', 'is', null),
          eb('r.cancel_reason', 'is', null),
          eb.or([
            eb('r.settlement_id', 'is', null),
            eb(sql<string>`attempt.result->>'outcome'`, 'in', ['skipped', 'grant-archived', 'grant-inactive']),
          ]),
        ]),
      ]),
    );
}

/** The pool's queue: an open attempt, else expired swaps first, then Canton order. `current` leaves out waiting swaps. */
function selectSwapSettlement(db: Db, poolId: string, current?: PoolState) {
  const now = new Date().toISOString();
  const queue = selectSettlementQueue(db)
    .where('r.pool_id', '=', poolId)
    .select([
      'r.pool_id as poolId',
      'r.input_allocation as inputAllocation',
      'r.output_allocation as outputAllocation',
      'r.trader_party as partyId',
      'r.grant_id as grantCid',
      'r.terms',
      'r.swap_id as swapId',
      'r.cancel_reason as cancelReason',
      'r.ledger_offset as ledgerOffset',
      'r.node_id as nodeId',
      // The pool skips a settlement at or after the deadline, so the venue cancels from then on, not earlier.
      isDeadlineReached(now).as('deadlineReached'),
      countDeferredPrices.as('deferredPrices'),
      'attempt.result',
      'running.command_id as commandId',
      'running.operator_party as operator',
      'running.begin_offset as beginOffset',
    ])
    // Cancellation leaves the pool state alone, so an expired swap can return ahead of a deferred head.
    .orderBy('deadlineReached', 'desc')
    .orderBy('r.ledger_offset')
    .orderBy('r.node_id')
    .limit(1);
  return current ? queue.where((eb) => eb.not(isWaiting(current, now))) : queue;
}

type QueuedSwap = InferResult<ReturnType<typeof selectSwapSettlement>>[number];

const isDeferredSkip = ({ result, deadlineReached }: QueuedSwap) =>
  !deadlineReached && result?.outcome === 'skipped' && isSwapSettlementDeferred(result.reason);

/** What a queued swap gets next. A deferred swap reaches this only once the pool changed or it hit the price limit. */
function chooseSwapSettlement({ deadlineReached, result, deferredPrices }: QueuedSwap): CancelReason | 'settle' {
  if (deadlineReached) return 'Deadline';
  if (!result) return 'settle';
  if (result.outcome === 'grant-archived' || result.outcome === 'grant-inactive') return 'Access';
  if (result.outcome !== 'skipped') throw new Error('Invalid result in the swap settlement queue');
  if (result.reason === 'AccessMismatch') return 'Access';
  if (result.reason === 'Expired') return 'Deadline';
  if (!isSwapSettlementDeferred(result.reason)) return 'Terms';
  return deferredPrices >= MAX_DEFERRED_PRICES ? 'Limit' : 'settle';
}

function toSwapSettlement(poolId: string, operator: string, row: QueuedSwap, cancelReason: CancelReason | null) {
  const { commandId, beginOffset, partyId, grantCid, inputAllocation, outputAllocation, swapId, terms } = row;
  return {
    commandId,
    operator,
    beginOffset: beginOffset === null ? null : Number(beginOffset),
    requests: [
      {
        poolId,
        partyId,
        grantCid,
        inputAllocation,
        outputAllocation,
        swapId: decodeText(swapId),
        terms: { ...terms, requestId: decodeText(terms.requestId) },
        cancelReason,
      },
    ],
  };
}

/**
 * Checks the grant of one waiting swap per idle pass, in queue order, so a revoked grant returns the funds before the
 * pool changes, without a ledger read per waiting swap.
 */
async function findRevokedWaitingSwap(db: Db, poolId: string, operator: string, dvv: string, current: PoolState) {
  const now = new Date().toISOString();
  const waiting = selectSwapSettlement(db, poolId).where(isWaiting(current, now));
  const previous = grantChecks.get(poolId);
  const row =
    (previous &&
      (await waiting
        .where(sql<boolean>`(r.ledger_offset, r.node_id) > (${previous.ledgerOffset}, ${previous.nodeId})`)
        .executeTakeFirst())) ??
    (await waiting.executeTakeFirst());
  if (!row) {
    grantChecks.delete(poolId);
    return;
  }
  grantChecks.set(poolId, { ledgerOffset: row.ledgerOffset, nodeId: row.nodeId });
  if (await findGrantRejection(dvv, Number(row.ledgerOffset), row.grantCid))
    return toSwapSettlement(poolId, operator, row, 'Access');
}

/**
 * The open attempt, or the next swap to settle or cancel once discovery has passed it. One pool read per pass: the
 * queue then leaves out the deferred swaps the current state still holds back.
 */
async function findNextSettlement(db: Db, poolId: string) {
  const head = await selectSwapSettlement(db, poolId).executeTakeFirst();
  if (!head) return;
  const operator = head.operator ?? (await swapSettlementLedger.loadOperator());
  if (head.commandId !== null) return toSwapSettlement(poolId, operator, head, head.cancelReason);
  const dvv = await loadVenueDvv(operator);
  if (!dvv) return;
  const offset = await loadSwapHistoryCursor(db, dvv);
  const current = isDeferredSkip(head) ? await loadSwapSettlementState(poolId, operator) : undefined;
  const row = current ? await selectSwapSettlement(db, poolId, current).executeTakeFirst() : head;
  if (row && Number(row.ledgerOffset) <= offset) {
    const decision = chooseSwapSettlement(row);
    return toSwapSettlement(poolId, operator, row, decision === 'settle' ? null : decision);
  }
  if (current) return findRevokedWaitingSwap(db, poolId, operator, dvv, current);
}

async function insertSwapSettlement(db: Db, attempt: SettlementAttempt<SwapSettlementRequest>) {
  const { inputAllocation, cancelReason } = requireSettlementSwap(attempt);
  await db.transaction().execute(async (trx) => {
    await insertSettlement(trx, 'swap', attempt, inputAllocation);
    await trx
      .updateTable('swap_requests')
      .set({
        settlement_id: attempt.commandId,
        cancel_reason: cancelReason,
      })
      .where('input_allocation', '=', inputAllocation)
      .where('pool_id', '=', attempt.poolId)
      .where('input_withdrawal_update_id', 'is', null)
      .where('output_withdrawal_update_id', 'is', null)
      .returning('input_allocation')
      .executeTakeFirstOrThrow();
  });
}

export const swapSettlementStore: SettlementStore<SwapSettlementRequest, SwapSettlementResult> = {
  listUnsettledPools: (db) => selectSettlementQueue(db).select('r.pool_id as poolId').distinct().execute(),
  findNextSettlement,
  insertSettlement: insertSwapSettlement,
  saveSettlementOffset,
  saveSettlementResult: (db, { commandId }, result) => saveSettlementResult(db, commandId, result),
};
