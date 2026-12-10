import { ALLOCATION_WITHDRAW_CHOICE, REQUEST_SWAP_CHOICE, SwapTerms, toSwapSettlementId } from '@canton-dex/shared';
import { AllocationV2 } from '@canton-network/core-token-standard-v2';
import { Value } from '@sinclair/typebox/value';
import { parseDecimal, requireObject, requireText } from '../canton/helpers.js';
import { scanHistoryPages } from '../canton/history.js';
import { getChoiceExercises, type Transaction } from '../canton/ledger.js';
import type { Db } from '../platform/database.js';
import { loadPackages } from '../venue/packages.js';
import { loadVenueDvv, operatorLedger } from '../venue/pools.js';
import { insertSwapRequest, loadSwapHistoryOffset, markSwapAllocationWithdrawn, saveSwapHistoryPage } from './store.js';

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

async function saveSwapTransaction(db: Db, tx: Transaction, dvv: string, grantTemplate: string, interfaceId: string) {
  for (const exercise of getChoiceExercises(tx, grantTemplate, REQUEST_SWAP_CHOICE)) {
    const result = requireObject(exercise.exerciseResult);
    const party = requireText(result.trader);
    const { terms } = result;
    if (exercise.actingParties.length !== 1 || exercise.actingParties[0] !== party || !Value.Check(SwapTerms, terms))
      throw new Error('The swap exercise has invalid terms or a different trader');
    const input = requireText(result.inputAllocation);
    const output = requireText(result.outputAllocation);
    const settlement = requireAllocationSettlement(tx, input, interfaceId);
    if (settlement.executors.length !== 1 || settlement.executors[0] !== dvv) continue;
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
    await insertSwapRequest(db, {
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
    });
  }

  for (const event of tx.events) {
    if (!('ExercisedEvent' in event)) continue;
    const ex = event.ExercisedEvent;
    if (ex.choice !== ALLOCATION_WITHDRAW_CHOICE || ex.interfaceId !== interfaceId || ex.actingParties.length !== 1)
      continue;
    const result = AllocationV2.AllocationResult.decoder.run(ex.exerciseResult);
    if (!result.ok || result.result.output.tag !== 'AllocationResult_Withdrawn') continue;
    await markSwapAllocationWithdrawn(db, requireText(ex.actingParties[0]), ex.contractId, tx.updateId);
  }
}

/** Commit a page together with its cursor. Readers can share a prefix and reach different ledger ends. */
export async function reconcileSwapRequests(db: Db): Promise<void> {
  const [dvv, { access, allocation }] = await Promise.all([
    operatorLedger.loadPrimaryParty().then(loadVenueDvv),
    loadPackages(),
  ]);
  if (!dvv) throw new Error('The venue cannot read swap history');
  const offset = await loadSwapHistoryOffset(db, dvv);
  const readers = () => ({ scope: 'parties' as const, parties: [dvv] });
  const history = await scanHistoryPages(operatorLedger, offset, readers, [access.query], {
    interfaces: [allocation.query],
    savePage: (begin, end, transactions) =>
      saveSwapHistoryPage(db, dvv, begin, end, async (trx) => {
        for (const tx of transactions) await saveSwapTransaction(trx, tx, dvv, access.id, allocation.id);
      }),
  });
  if (history.outcome === 'incomplete')
    throw new Error('Swap history is incomplete or pruned beyond the last saved offset');
}

const POLL_INTERVAL_MS = 1_000;
const RETRY_INTERVAL_MS = 30_000;

export function startSwapDiscovery(db: Db, onError: (error: unknown) => void) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  async function poll() {
    let delay = POLL_INTERVAL_MS;
    try {
      await reconcileSwapRequests(db);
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
