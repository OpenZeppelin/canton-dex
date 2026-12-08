import { randomUUID } from 'node:crypto';
import type { Db } from '../platform/database.js';
import type { settlementLedger, SettlementAttempt } from './settlement-ledger.js';
import {
  findNextSettlement,
  insertSettlement,
  listUnsettledPools,
  saveSettlementOffset,
  saveSettlementResult,
  runWithSettlementPoolLock,
} from './store.js';

type SettlementLedger = typeof settlementLedger;

async function settleNextBatch(db: Db, poolId: string, ledger: SettlementLedger) {
  const row = await findNextSettlement(db, poolId);
  if (!row) return;
  const { preparation, settlementId } = row.preparation;
  const attempt: SettlementAttempt = {
    poolId,
    deposits: [{ preparation, settlementId, allocations: row.confirmation }],
    commandId: row.command_id ?? randomUUID(),
    operator: row.operator_party ?? (await ledger.loadOperator()),
    beginOffset: row.begin_offset === null ? await ledger.loadLedgerEnd() : Number(row.begin_offset),
  };
  if (row.command_id === null) await insertSettlement(db, row.id, attempt);
  const history = await ledger.findSettlement(attempt);
  if (history.outcome === 'incomplete') return;
  if (history.outcome === 'found') {
    await saveSettlementResult(db, row.id, history.result);
    return;
  }
  if (history.end > attempt.beginOffset) await saveSettlementOffset(db, row.id, history.end);
  const checked = { ...attempt, beginOffset: history.end };
  const submission = await ledger.submitSettlement(checked);
  const committed = await ledger.findSettlement(checked);
  if (committed.outcome === 'found') {
    await saveSettlementResult(db, row.id, committed.result);
  } else if (
    submission.outcome === 'grant-archived' &&
    committed.outcome === 'absent' &&
    committed.end >= submission.ledgerOffset
  ) {
    // The command may have committed before the original grant was archived.
    await saveSettlementResult(db, row.id, submission);
  }
}

/** Each poll can start work on new pools while earlier submissions are still in flight. */
export function createSettlementEngine(db: Db, ledger: SettlementLedger, onError: (error: unknown) => void) {
  const activePools = new Map<string, Promise<void>>();
  let polling: Promise<void> | undefined;

  async function scheduleSettlements() {
    for (const { poolId } of await listUnsettledPools(db)) {
      if (activePools.has(poolId)) continue;
      const work = runWithSettlementPoolLock(db, poolId, (connection) => settleNextBatch(connection, poolId, ledger))
        .catch(onError)
        .finally(() => activePools.delete(poolId));
      activePools.set(poolId, work);
    }
  }
  return {
    poll() {
      polling ??= scheduleSettlements()
        .catch(onError)
        .finally(() => {
          polling = undefined;
        });
      return polling;
    },
    async drain() {
      await polling;
      await Promise.all(activePools.values());
    },
  };
}
