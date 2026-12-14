import type { CancelReason } from '@canton-dex/shared';
import { sql, type InferResult } from 'kysely';
import { ledgerTimeToleranceMs } from '../canton/helpers.js';
import type { Db, SwapSettlementResult } from '../platform/database.js';
import type { SettlementAttempt, SettlementStore } from '../settlements/settlement-engine.js';
import { insertSettlement, saveSettlementOffset, saveSettlementResult } from '../settlements/store.js';
import { loadVenueDvv } from '../venue/pools.js';
import { isPoolRunning } from '../venue/store.js';
import {
  findSwapGrantRejection,
  loadSwapSettlementState,
  requireSettlementSwap,
  swapSettlementLedger,
  type SwapSettlementRequest,
} from './settlement-ledger.js';
import { decodeText, isSwapSettlementDeferred, loadSwapHistoryCursor } from './store.js';

const MAX_DEFERRED_PRICES = 3;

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

function selectSwapSettlement(db: Db, poolId: string) {
  const deadlineThreshold = new Date(Date.now() + ledgerTimeToleranceMs).toISOString();
  return (
    selectSettlementQueue(db)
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
        sql<boolean>`(r.terms->>'settlementDeadline')::timestamptz <= ${deadlineThreshold}::timestamptz`.as(
          'deadlineReached',
        ),
        'attempt.result',
        sql<boolean>`exists (
          select 1 from swap_unresolved_exercises as u
          join swap_history_cursors as c using (dvv)
          where u.ledger_offset > c.pruned_through
            and (u.ledger_offset, u.node_id) < (r.ledger_offset, r.node_id)
        )`.as('hasEarlierUnresolved'),
        'running.command_id as commandId',
        'running.operator_party as operator',
        'running.begin_offset as beginOffset',
      ])
      // Cancellation leaves the pool state alone, so an expired swap can return ahead of a deferred head.
      .orderBy('deadlineReached', 'desc')
      .orderBy('r.ledger_offset')
      .orderBy('r.node_id')
      .limit(1)
  );
}

type QueuedSwap = InferResult<ReturnType<typeof selectSwapSettlement>>[number];

async function chooseSwapSettlement(
  db: Db,
  row: QueuedSwap,
  operator: string,
  dvv: string,
): Promise<CancelReason | 'settle' | 'defer'> {
  if (row.deadlineReached) return 'Deadline';
  const { result } = row;
  if (!result) return 'settle';
  if (result.outcome === 'grant-archived' || result.outcome === 'grant-inactive') return 'Access';
  if (result.outcome !== 'skipped') throw new Error('Invalid result in the swap settlement queue');
  if (result.reason === 'AccessMismatch') return 'Access';
  if (result.reason === 'Expired') return 'Deadline';
  if (!isSwapSettlementDeferred(result.reason)) return 'Terms';

  const { states } = await db
    .selectFrom('settlements')
    .where('swap_input_allocation', '=', row.inputAllocation)
    .where(sql<string>`result->>'outcome'`, '=', 'skipped')
    .select(sql<number>`count(distinct (result->>'stateCid', result->>'configCid'))::integer`.as('states'))
    .executeTakeFirstOrThrow();
  if (states >= MAX_DEFERRED_PRICES) return 'Limit';
  const { stateCid, configCid } = await loadSwapSettlementState(row.poolId, operator);
  if (stateCid !== result.stateCid || configCid !== result.configCid) return 'settle';
  return (await findSwapGrantRejection(dvv, Number(row.ledgerOffset), row.grantCid)) ? 'Access' : 'defer';
}

async function findNextSettlement(db: Db, poolId: string) {
  const queue = selectSwapSettlement(db, poolId);
  let row = await queue.executeTakeFirst();
  if (!row) return;
  const operator = row.operator ?? (await swapSettlementLedger.loadOperator());
  let { cancelReason } = row;
  if (row.commandId === null) {
    const dvv = await loadVenueDvv(operator);
    if (!dvv) return;
    const { offset } = await loadSwapHistoryCursor(db, dvv);
    for (;;) {
      if (Number(row.ledgerOffset) > offset) return;
      const decision = await chooseSwapSettlement(db, row, operator, dvv);
      // Discovery can advance past an undecoded exercise. Its pool may be unknown until it is retried.
      if (row.hasEarlierUnresolved && (decision === 'settle' || decision === 'defer')) return;
      if (decision !== 'defer') {
        cancelReason = decision === 'settle' ? null : decision;
        break;
      }
      row = await queue
        .where(sql<boolean>`(r.ledger_offset, r.node_id) > (${row.ledgerOffset}, ${row.nodeId})`)
        .executeTakeFirst();
      if (!row) return;
    }
  }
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
