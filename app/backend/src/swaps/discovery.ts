import { ALLOCATION_WITHDRAW_CHOICE, REQUEST_SWAP_CHOICE, SwapTerms, toSwapSettlementId } from '@canton-dex/shared';
import { AllocationV2 } from '@canton-network/core-token-standard-v2';
import { Value } from '@sinclair/typebox/value';
import { parseDecimal, requireObject, requireText } from '../canton/helpers.js';
import { loadPrunedOffset, scanHistoryPages } from '../canton/history.js';
import { getChoiceExercises, type Transaction } from '../canton/ledger.js';
import type { Db } from '../platform/database.js';
import { loadPackages } from '../venue/packages.js';
import { loadVenueDvv, operatorLedger } from '../venue/pools.js';
import {
  clearUnresolvedSwap,
  deferUnresolvedSwapOffset,
  insertSwapRequest,
  listUnresolvedSwapOffsets,
  loadSwapHistoryCursor,
  markSwapAllocationWithdrawn,
  saveSwapHistoryGap,
  saveSwapHistoryPage,
  saveUnresolvedSwap,
  suspendPrunedSwapRetries,
  withSwapHistoryCursorLock,
} from './store.js';
import { loadSwapAllocationInterface } from './swap-ledger.js';

type SwapExercise = ReturnType<typeof getChoiceExercises>[number];

function requireAllocationSettlement(tx: Transaction, allocation: string, interfaceId: string) {
  for (const event of tx.events) {
    if (!('CreatedEvent' in event) || event.CreatedEvent.contractId !== allocation) continue;
    for (const view of event.CreatedEvent.interfaceViews ?? []) {
      if (view.interfaceId !== interfaceId || view.viewStatus.code !== 0 || !view.viewValue) continue;
      const settlement = AllocationV2.SettlementInfo.decoder.run(requireObject(view.viewValue).settlement);
      if (settlement.ok) return settlement.result;
    }
  }
  throw new Error('The swap transaction has no settlement view for its allocation');
}

function readSwapPair(tx: Transaction, exercise: SwapExercise, dvv: string, interfaceId: string) {
  const result = requireObject(exercise.exerciseResult);
  const party = requireText(result.trader);
  const { terms } = result;
  if (exercise.actingParties.length !== 1 || exercise.actingParties[0] !== party || !Value.Check(SwapTerms, terms))
    throw new Error('The swap exercise has invalid terms or a different trader');
  const input = requireText(result.inputAllocation);
  const output = requireText(result.outputAllocation);
  const settlement = requireAllocationSettlement(tx, input, interfaceId);
  if (settlement.executors.length !== 1 || settlement.executors[0] !== dvv) return undefined;
  const receipt = requireAllocationSettlement(tx, output, interfaceId);
  if (
    output === input ||
    !settlement.cid ||
    receipt.cid !== settlement.cid ||
    receipt.id !== settlement.id ||
    receipt.executors.length !== 1 ||
    receipt.executors[0] !== dvv ||
    settlement.id !== toSwapSettlementId(terms)
  )
    throw new Error('The two swap allocations do not match the signed settlement');
  return {
    inputAllocation: input,
    outputAllocation: output,
    partyId: party,
    poolId: settlement.cid,
    grantCid: exercise.contractId,
    terms: { ...terms, amountIn: parseDecimal(terms.amountIn), minOut: parseDecimal(terms.minOut) },
    swapId: settlement.id,
    updateId: tx.updateId,
    ledgerOffset: tx.offset,
    nodeId: exercise.nodeId,
    synchronizerId: tx.synchronizerId,
    createdAt: tx.effectiveAt,
  };
}

function readField(payload: unknown, field: string): unknown {
  return typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>)[field] : undefined;
}

function getUnresolvedEvidence(exercise: SwapExercise) {
  const requestId = readField(readField(exercise.exerciseResult, 'terms'), 'requestId');
  const inputAllocation = readField(exercise.exerciseResult, 'inputAllocation');
  const outputAllocation = readField(exercise.exerciseResult, 'outputAllocation');
  // If a key is absent, it cannot rule out a concurrent dispatch.
  const [partyId, otherActor] = exercise.actingParties;
  return {
    ...(partyId && !otherActor ? { partyId } : {}),
    grantCid: exercise.contractId,
    ...(typeof requestId === 'string' && requestId ? { requestId } : {}),
    ...(typeof inputAllocation === 'string' && inputAllocation ? { inputAllocation } : {}),
    ...(typeof outputAllocation === 'string' && outputAllocation ? { outputAllocation } : {}),
  };
}

async function saveSwapTransaction(db: Db, tx: Transaction, dvv: string, grantTemplate: string, interfaceId: string) {
  for (const exercise of getChoiceExercises(tx, grantTemplate, REQUEST_SWAP_CHOICE)) {
    let swap: ReturnType<typeof readSwapPair>;
    try {
      swap = readSwapPair(tx, exercise, dvv, interfaceId);
    } catch {
      await saveUnresolvedSwap(db, {
        dvv,
        offset: tx.offset,
        nodeId: exercise.nodeId,
        ...getUnresolvedEvidence(exercise),
      });
      continue;
    }
    if (swap) await insertSwapRequest(db, swap);
    await clearUnresolvedSwap(db, dvv, tx.offset, exercise.nodeId);
  }

  for (const event of tx.events) {
    if (!('ExercisedEvent' in event)) continue;
    const ex = event.ExercisedEvent;
    if (ex.choice !== ALLOCATION_WITHDRAW_CHOICE || ex.interfaceId !== interfaceId || ex.actingParties.length !== 1)
      continue;
    const result = AllocationV2.AllocationResult.decoder.run(ex.exerciseResult);
    if (!result.ok || result.result.output.tag !== 'AllocationResult_Withdrawn') continue;
    const [partyId] = ex.actingParties;
    if (partyId) await markSwapAllocationWithdrawn(db, partyId, ex.contractId, tx.updateId);
  }
}

async function loadSwapHistory(db: Db) {
  const [dvv, { access }, allocation] = await Promise.all([
    operatorLedger.loadPrimaryParty().then(loadVenueDvv),
    loadPackages(),
    loadSwapAllocationInterface(),
  ]);
  if (!dvv) throw new Error('The venue cannot read swap history');
  const { offset } = await loadSwapHistoryCursor(db, dvv);
  const readers = () => ({ scope: 'parties' as const, parties: [dvv] });
  const saveTransactions = async (trx: Db, transactions: readonly Transaction[]) => {
    for (const tx of transactions) await saveSwapTransaction(trx, tx, dvv, access.id, allocation.id);
  };
  const history = await scanHistoryPages(operatorLedger, offset, readers, [access.query], {
    interfaces: [allocation.query],
    savePrunedPrefix: (end) => saveSwapHistoryGap(db, dvv, end),
    savePage: (begin, end, transactions) =>
      saveSwapHistoryPage(db, dvv, begin, end, (trx) => saveTransactions(trx, transactions)),
  });
  if (history.outcome === 'incomplete') throw new Error('Swap history is incomplete');
  const cursor = await loadSwapHistoryCursor(db, dvv);
  return { dvv, endOffset: Math.max(history.end, cursor.offset), prunedThrough: cursor.prunedThrough };
}

export type SwapHistory = Awaited<ReturnType<typeof loadSwapHistory>>;
const runningScans = new WeakMap<Db, Promise<SwapHistory>>();

/** Each application database has one venue DVV. Join its active scan unless the caller just observed a record time. */
export async function reconcileSwapRequests(db: Db, fresh = false): Promise<SwapHistory> {
  if (fresh) await runningScans.get(db)?.catch(() => undefined);
  const running = runningScans.get(db);
  if (running) return running;
  const scan = loadSwapHistory(db).finally(() => runningScans.delete(db));
  runningScans.set(db, scan);
  return scan;
}

export async function retryUnresolvedSwaps(
  db: Db,
  { dvv, prunedThrough }: SwapHistory,
  onError: (error: unknown) => void,
) {
  let offsets = await listUnresolvedSwapOffsets(db, dvv, prunedThrough);
  if (offsets[0] === undefined) return;
  const prunedOffset = await loadPrunedOffset(operatorLedger);
  if (!Number.isSafeInteger(prunedOffset) || prunedOffset < 0) throw new Error('Invalid participant pruning offset');
  if (offsets[0] <= prunedOffset) {
    await suspendPrunedSwapRetries(db, dvv, prunedOffset);
    offsets = await listUnresolvedSwapOffsets(db, dvv, prunedOffset);
  }
  if (offsets.length === 0) return;
  const [{ access }, allocation] = await Promise.all([loadPackages(), loadSwapAllocationInterface()]);
  for (const offset of offsets) {
    try {
      await deferUnresolvedSwapOffset(db, dvv, offset);
      await scanHistoryPages(operatorLedger, offset - 1, () => ({ scope: 'parties', parties: [dvv] }), [access.query], {
        interfaces: [allocation.query],
        endOffset: offset,
        savePage: (_begin, _end, transactions) =>
          withSwapHistoryCursorLock(db, dvv, async (trx) => {
            for (const tx of transactions) await saveSwapTransaction(trx, tx, dvv, access.id, allocation.id);
          }),
      });
    } catch (cause) {
      onError(new Error(`Could not retry unresolved swap at offset ${String(offset)}`, { cause }));
    }
  }
}

const POLL_INTERVAL_MS = 1_000;
const RETRY_INTERVAL_MS = 30_000;

export function startSwapDiscovery(db: Db, onError: (error: unknown) => void) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  async function poll() {
    let delay = POLL_INTERVAL_MS;
    try {
      await retryUnresolvedSwaps(db, await reconcileSwapRequests(db), onError);
    } catch (error) {
      onError(error);
      delay = RETRY_INTERVAL_MS;
    }
    if (!stopped) {
      timer = setTimeout(() => {
        active = poll();
      }, delay);
    }
  }
  let active = poll();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await active;
  };
}
