import { ALLOCATION_WITHDRAW_CHOICE, REQUEST_SWAP_CHOICE, SwapTerms, toSwapSettlementId } from '@canton-dex/shared';
import { AllocationV2 } from '@canton-network/core-token-standard-v2';
import { Value } from '@sinclair/typebox/value';
import { parseDecimal, requireObject, requireText } from '../canton/helpers.js';
import { loadPrunedOffset, scanHistory, type HistoryPages } from '../canton/history.js';
import { getChoiceExercises, type Transaction } from '../canton/ledger.js';
import type { Db } from '../platform/database.js';
import { loadPackages } from '../venue/packages.js';
import { loadVenueDvv, operatorLedger } from '../venue/pools.js';
import * as store from './store.js';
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

/** The venue's pair of a swap exercise, or undefined for another venue's. Throws when the evidence is incomplete. */
function readSwapPair(tx: Transaction, exercise: SwapExercise, dvv: string, interfaceId: string) {
  const result = requireObject(exercise.exerciseResult);
  const partyId = requireText(result.trader);
  const { terms } = result;
  if (exercise.actingParties.length !== 1 || exercise.actingParties[0] !== partyId || !Value.Check(SwapTerms, terms))
    throw new Error('The swap exercise has invalid terms or a different trader');
  const [inputAllocation, outputAllocation] = [
    requireText(result.inputAllocation),
    requireText(result.outputAllocation),
  ];
  const settlement = requireAllocationSettlement(tx, inputAllocation, interfaceId);
  const isVenue = (executors: readonly string[]) => executors.length === 1 && executors[0] === dvv;
  if (!isVenue(settlement.executors)) return undefined;
  const receipt = requireAllocationSettlement(tx, outputAllocation, interfaceId);
  if (
    outputAllocation === inputAllocation ||
    !settlement.cid ||
    receipt.cid !== settlement.cid ||
    receipt.id !== settlement.id ||
    !isVenue(receipt.executors) ||
    settlement.id !== toSwapSettlementId(terms)
  )
    throw new Error('The two swap allocations do not match the signed settlement');
  return {
    inputAllocation,
    outputAllocation,
    partyId,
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

/** The keys an undecodable exercise still shows. If a key is absent, it cannot rule out a concurrent dispatch. */
function getUnresolvedEvidence({ exerciseResult, actingParties, contractId }: SwapExercise) {
  const read = (value: unknown, field: string): unknown =>
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[field] : undefined;
  const fields = {
    requestId: read(read(exerciseResult, 'terms'), 'requestId'),
    inputAllocation: read(exerciseResult, 'inputAllocation'),
    outputAllocation: read(exerciseResult, 'outputAllocation'),
  };
  const known = Object.entries(fields).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && !!entry[1],
  );
  const [partyId, otherActor] = actingParties;
  return { ...(partyId && !otherActor ? { partyId } : {}), grantCid: contractId, ...Object.fromEntries(known) };
}

async function saveSwapTransaction(db: Db, tx: Transaction, dvv: string, grantTemplate: string, interfaceId: string) {
  for (const exercise of getChoiceExercises(tx, grantTemplate, REQUEST_SWAP_CHOICE)) {
    let swap: ReturnType<typeof readSwapPair>;
    try {
      swap = readSwapPair(tx, exercise, dvv, interfaceId);
    } catch {
      const evidence = getUnresolvedEvidence(exercise);
      await store.saveUnresolvedSwap(db, { dvv, offset: tx.offset, nodeId: exercise.nodeId, ...evidence });
      continue;
    }
    if (swap) await store.insertSwapRequest(db, swap);
    await store.clearUnresolvedSwap(db, dvv, tx.offset, exercise.nodeId);
  }
  for (const event of tx.events) {
    if (!('ExercisedEvent' in event)) continue;
    const { choice, interfaceId: exercised, actingParties, exerciseResult, contractId } = event.ExercisedEvent;
    const [partyId, ...others] = actingParties;
    if (choice !== ALLOCATION_WITHDRAW_CHOICE || exercised !== interfaceId || !partyId || others.length) continue;
    const result = AllocationV2.AllocationResult.decoder.run(exerciseResult);
    if (result.ok && result.result.output.tag === 'AllocationResult_Withdrawn')
      await store.markSwapAllocationWithdrawn(db, partyId, contractId, tx.updateId);
  }
}

/** Scans the venue's swap history from `beginOffset`, saving each page's pairs and withdrawals with `savePage`. */
async function scanSwapHistory(
  dvv: string,
  beginOffset: number,
  pages: (save: (trx: Db, transactions: readonly Transaction[]) => Promise<void>) => Omit<HistoryPages, 'interfaces'>,
) {
  const [{ access }, allocation] = await Promise.all([loadPackages(), loadSwapAllocationInterface()]);
  const save = async (trx: Db, transactions: readonly Transaction[]) => {
    for (const tx of transactions) await saveSwapTransaction(trx, tx, dvv, access.id, allocation.id);
  };
  const readers = () => ({ scope: 'parties' as const, parties: [dvv] });
  return scanHistory(operatorLedger, beginOffset, readers, [access.query], () => undefined, {
    interfaces: [allocation.query],
    ...pages(save),
  });
}

async function loadSwapHistory(db: Db) {
  const dvv = await operatorLedger.loadPrimaryParty().then(loadVenueDvv);
  if (!dvv) throw new Error('The venue cannot read swap history');
  const { offset } = await store.loadSwapHistoryCursor(db, dvv);
  const history = await scanSwapHistory(dvv, offset, (save) => ({
    savePrunedPrefix: (end) => store.saveSwapHistoryGap(db, dvv, end),
    savePage: (begin, end, transactions) =>
      store.saveSwapHistoryPage(db, dvv, begin, end, (trx) => save(trx, transactions)),
  }));
  if (history.outcome === 'incomplete') throw new Error('Swap history is incomplete');
  const cursor = await store.loadSwapHistoryCursor(db, dvv);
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

/** Reads each due unresolved offset again. Pruned offsets stop retrying but keep their evidence. */
export async function retryUnresolvedSwaps(
  db: Db,
  { dvv, prunedThrough }: SwapHistory,
  onError: (error: unknown) => void,
) {
  let offsets = await store.listUnresolvedSwapOffsets(db, dvv, prunedThrough);
  if (offsets[0] === undefined) return;
  const prunedOffset = await loadPrunedOffset(operatorLedger);
  if (!Number.isSafeInteger(prunedOffset) || prunedOffset < 0) throw new Error('Invalid participant pruning offset');
  if (offsets[0] <= prunedOffset) {
    await store.suspendPrunedSwapRetries(db, dvv, prunedOffset);
    offsets = await store.listUnresolvedSwapOffsets(db, dvv, prunedOffset);
  }
  for (const offset of offsets) {
    try {
      await store.deferUnresolvedSwapOffset(db, dvv, offset);
      await scanSwapHistory(dvv, offset - 1, (save) => ({
        endOffset: offset,
        savePage: (_begin, _end, transactions) =>
          store.withSwapHistoryCursorLock(db, dvv, (trx) => save(trx, transactions)),
      }));
    } catch (cause) {
      onError(new Error(`Could not retry unresolved swap at offset ${String(offset)}`, { cause }));
    }
  }
}

const POLL_INTERVAL_MS = 1_000;
const RETRY_INTERVAL_MS = 30_000;

/** Polls the swap history every second, or every 30 seconds after a failure, until the returned stop resolves. */
export function startSwapDiscovery(db: Db, onError: (error: unknown) => void) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  async function poll() {
    let delayMs = POLL_INTERVAL_MS;
    try {
      await retryUnresolvedSwaps(db, await reconcileSwapRequests(db), onError);
    } catch (error) {
      onError(error);
      delayMs = RETRY_INTERVAL_MS;
    }
    if (!stopped)
      timer = setTimeout(() => {
        active = poll();
      }, delayMs);
  }
  let active = poll();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await active;
  };
}
