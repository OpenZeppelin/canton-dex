import type { CancelReason } from '@canton-dex/shared';
import { sql, type InferResult } from 'kysely';
import { MAX_SETTLEMENT_ATTEMPT_SIZE } from '../liquidity-requests/store.js';
import type { ClosedSwapAttempt, Db, SwapSettlementResult } from '../platform/database.js';
import type { DryRunSkip } from '../settlements/dry-run.js';
import { toPendingSettlement, type SettlementAttempt, type SettlementStore } from '../settlements/settlement-engine.js';
import {
  deferSkippedRequests,
  insertSettlementRow,
  isRetryDue,
  saveSettlementOffset,
  saveSettlementRowResult,
  SKIP_CANCEL_REASONS,
} from '../settlements/store.js';
import { loadVenueDvv } from '../venue/pools.js';
import { isPoolRunning } from '../venue/store.js';
import { findGrantRejection } from '../settlements/settlement-ledger.js';
import { loadSwapSettlementState, swapSettlementLedger, type SwapSettlementRequest } from './settlement-ledger.js';
import { DEFERRED_SWAP_SKIPS, isSwapSettlementDeferred, loadSwapHistoryCursor, toDecodedSwap } from './store.js';

const MAX_DEFERRED_PRICES = 3;

/** Per pool, the last waiting swap whose grant an idle pass checked, so the checks go through the queue in turn. */
const grantChecks = new Map<string, { ledgerOffset: string; nodeId: number }>();

type PoolState = Awaited<ReturnType<typeof loadSwapSettlementState>>;

const isDeadlineReached = (now: string) =>
  sql<boolean>`(r.terms->>'settlementDeadline')::timestamptz <= ${now}::timestamptz`;

const swapResult = sql<SwapSettlementResult | null>`attempt.result->'requestResults'->r.input_allocation`;
const previousResult = sql`s.result->'requestResults'->r.input_allocation`;

/** The distinct pool states and configurations at which the pool skipped the swap. */
const countDeferredPrices = sql<number>`(
  select count(distinct (${previousResult}->>'stateCid', ${previousResult}->>'configCid'))::integer
  from settlements as s
  where s.kind = 'swap' and s.result->'requestResults' ? r.input_allocation and ${previousResult}->>'outcome' = 'skipped'
)`;

/** A deferred swap waits while the pool keeps the state and configuration that skipped it, below the price limit. */
function isWaiting({ stateCid, configCid }: PoolState, now: string) {
  return sql<boolean>`coalesce(
    ${swapResult}->>'outcome' = 'skipped'
    and ${swapResult}->>'reason' in (${sql.join([...DEFERRED_SWAP_SKIPS])})
    and (${swapResult}->>'stateCid', ${swapResult}->>'configCid') = (${stateCid}, ${configCid})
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
          eb.or([
            eb.and([eb('r.settlement_id', 'is', null), isRetryDue('r')]),
            eb(sql<string>`${swapResult}->>'outcome'`, 'in', ['skipped', 'grant-archived', 'grant-inactive']),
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
      sql<boolean>`running.command_id is null and ${isDeadlineReached(now)}`.as('deadlineReached'),
      countDeferredPrices.as('deferredPrices'),
      swapResult.as('result'),
      'running.command_id as commandId',
      'running.operator_party as operator',
      'running.begin_offset as beginOffset',
    ])
    // Cancellation leaves the pool state alone, so an expired swap can return ahead of a deferred head.
    .orderBy('deadlineReached', 'desc')
    .orderBy('r.ledger_offset')
    .orderBy('r.node_id');
  return current ? queue.where((eb) => eb.not(isWaiting(current, now))) : queue;
}

type QueuedSwap = InferResult<ReturnType<typeof selectSwapSettlement>>[number];

const isDeferredSkip = ({ result, deadlineReached }: QueuedSwap) =>
  !deadlineReached && result?.outcome === 'skipped' && isSwapSettlementDeferred(result.reason);

/**
 * What a queued swap gets next. A deferred swap reaches this only once the pool changed or it hit the price limit. A
 * swap outside an open attempt has a cancel reason only when the settlement dry run gave it up.
 */
function chooseSwapSettlement({
  deadlineReached,
  cancelReason,
  result,
  deferredPrices,
}: QueuedSwap): CancelReason | 'settle' {
  if (deadlineReached) return 'Deadline';
  if (cancelReason) return cancelReason;
  if (!result) return 'settle';
  if (result.outcome === 'grant-archived' || result.outcome === 'grant-inactive') return 'Access';
  if (result.outcome !== 'skipped') throw new Error('Invalid result in the swap settlement queue');
  if (isSwapSettlementDeferred(result.reason) && deferredPrices < MAX_DEFERRED_PRICES) return 'settle';
  return SKIP_CANCEL_REASONS[result.reason];
}

function toSwapSettlementRequest(row: QueuedSwap, cancelReason: CancelReason | null) {
  const { poolId, partyId, grantCid, inputAllocation, outputAllocation, swapId, terms } = row;
  return toDecodedSwap({ poolId, partyId, grantCid, inputAllocation, outputAllocation, swapId, terms, cancelReason });
}

/**
 * Checks the grant of one waiting swap per idle pass, in queue order, so a revoked grant returns the funds before the
 * pool changes, without a ledger read per waiting swap.
 */
async function findRevokedWaitingSwap(db: Db, poolId: string, dvv: string, current: PoolState) {
  const now = new Date().toISOString();
  const waiting = selectSwapSettlement(db, poolId).where(isWaiting(current, now)).limit(1);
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
    return toPendingSettlement([toSwapSettlementRequest(row, 'Access')], row);
}

/**
 * The open attempt, or the next swap to settle or cancel once discovery has passed it. One pool read per pass: the
 * queue then leaves out the deferred swaps the current state still holds back.
 */
async function findNextSettlement(db: Db, poolId: string, selected?: readonly SwapSettlementRequest[]) {
  const last = selected?.at(-1)?.inputAllocation;
  const load = (current?: PoolState) =>
    selectSwapSettlement(db, poolId, current)
      .$if(last !== undefined, (query) =>
        query.where(sql<boolean>`(r.ledger_offset, r.node_id) >
          (select ledger_offset, node_id from swap_requests where input_allocation = ${last})`),
      )
      .limit(MAX_SETTLEMENT_ATTEMPT_SIZE - (selected?.length ?? 0))
      .execute();
  const rows = await load();
  const [head] = rows;
  if (!head) return;
  if (head.commandId !== null)
    return toPendingSettlement(
      rows.map((row) => toSwapSettlementRequest(row, row.cancelReason)),
      head,
    );
  const operator = await swapSettlementLedger.loadOperator();
  const dvv = await loadVenueDvv(operator);
  if (!dvv) return;
  const offset = await loadSwapHistoryCursor(db, dvv);
  const current = rows.some(isDeferredSkip) ? await loadSwapSettlementState(poolId, operator) : undefined;
  const requests: SwapSettlementRequest[] = [];
  for (const row of current ? await load(current) : rows) {
    if (Number(row.ledgerOffset) > offset) break;
    const decision = chooseSwapSettlement(row);
    if (decision !== 'settle') {
      if (!selected && !requests.length) return toPendingSettlement([toSwapSettlementRequest(row, decision)], row);
      break;
    }
    requests.push(toSwapSettlementRequest(row, null));
  }
  if (requests.length) return toPendingSettlement(requests, head);
  if (!selected && current) return findRevokedWaitingSwap(db, poolId, dvv, current);
}

async function insertSwapSettlement(db: Db, attempt: SettlementAttempt<SwapSettlementRequest>) {
  const inputs = attempt.requests.map(({ inputAllocation }) => inputAllocation);
  await db.transaction().execute(async (trx) => {
    await insertSettlementRow(trx, 'swap', attempt);
    const linked = await trx
      .updateTable('swap_requests')
      .set({
        settlement_id: attempt.commandId,
        cancel_reason: attempt.requests[0]?.cancelReason,
      })
      .where('input_allocation', 'in', inputs)
      .where('pool_id', '=', attempt.poolId)
      .where('input_withdrawal_update_id', 'is', null)
      .where('output_withdrawal_update_id', 'is', null)
      .returning('input_allocation')
      .execute();
    if (linked.length !== inputs.length) throw new Error('A swap of the attempt is no longer available');
  });
}

async function saveSwapSettlementResult(
  db: Db,
  { commandId }: SettlementAttempt<SwapSettlementRequest>,
  result: ClosedSwapAttempt,
) {
  if (result.outcome === 'committed') return saveSettlementRowResult(db, commandId, result);
  await db.transaction().execute(async (trx) => {
    await saveSettlementRowResult(trx, commandId, result);
    await trx
      .updateTable('swap_requests')
      .set({
        settlement_id: sql<string | null>`(
          select command_id from settlements where kind = 'swap' and result->'requestResults' ? swap_requests.input_allocation
          order by begin_offset desc limit 1
        )`,
      })
      .where('settlement_id', '=', commandId)
      .where('input_allocation', 'not in', Object.keys(result.requestResults))
      .execute();
  });
}

/**
 * Defers the skipped swaps, an `OutOfRange` one within the same limits as the others. The pool would abort the attempt
 * on a swap whose input takes its reserve out of the Daml `Decimal` range, so once the venue can no longer defer the
 * swap it keeps it out of the attempt for good: the next pass cancels it with `Limit`. A swap the pool already skipped
 * keeps its attempt and cannot be deferred, so its first `OutOfRange` prediction cancels it.
 */
async function deferSwapRequests(db: Db, skipped: readonly DryRunSkip<SwapSettlementRequest>[]) {
  const deferred = await deferSkippedRequests(
    db,
    'swap_requests',
    skipped,
    ({ inputAllocation, terms }) => ({ requestId: inputAllocation, deadline: terms.settlementDeadline }),
    { key: 'input_allocation', limitOutOfRange: true },
  );
  const givenUp = skipped
    .filter(({ request, reason }) => reason === 'OutOfRange' && !deferred.includes(request))
    .map(({ request }) => request);
  if (givenUp.length > 0)
    await db
      .updateTable('swap_requests')
      .set({ cancel_reason: 'Limit' })
      .where(
        'input_allocation',
        'in',
        givenUp.map(({ inputAllocation }) => inputAllocation),
      )
      .execute();
  return [...deferred, ...givenUp];
}

export const swapSettlementStore: SettlementStore<SwapSettlementRequest, ClosedSwapAttempt> = {
  listUnsettledPools: (db) => selectSettlementQueue(db).select('r.pool_id as poolId').distinct().execute(),
  findNextSettlement,
  deferRequests: deferSwapRequests,
  insertSettlement: insertSwapSettlement,
  saveSettlementOffset,
  saveSettlementResult: saveSwapSettlementResult,
};
