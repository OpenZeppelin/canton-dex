import {
  calculateSwapOutput,
  decimalToUnits,
  EMPTY_EXTRA_ARGS,
  isAtLeastMinimum,
  isPositiveDecimal,
  SwapTerms,
  toSwapSettlementId,
  type CancelReason,
  type SwapRequest,
} from '@canton-dex/shared';
import { Value } from '@sinclair/typebox/value';
import { parseDecimal, requireList, requireObject, requireText, toDisclosedContract } from '../canton/helpers.js';
import { scanHistory } from '../canton/history.js';
import { createExerciseCommand, getChoiceExercises, type Transaction } from '../canton/ledger.js';
import type { SwapSettlementResult } from '../platform/database.js';
import { createSettlementDryRun } from '../settlements/dry-run.js';
import {
  createRejectionLookupError,
  type SettlementAttempt,
  type SettlementLedger,
  type SettlementSubmission,
} from '../settlements/settlement-engine.js';
import {
  CANCEL_REQUEST_CHOICE,
  findGrantRejection,
  findInactiveContract,
  listSettlementDisclosures,
  loadSettlementPool,
  parseSkipReason,
  type SettlementPool,
} from '../settlements/settlement-ledger.js';
import { loadPackages } from '../venue/packages.js';
import { operatorLedger, parseFeeBps, parseTokenDecimals } from '../venue/pools.js';

export const SETTLE_SWAPS_CHOICE = 'VenueDelegation_SettleSwaps';

export type SwapSettlementRequest = Pick<
  SwapRequest,
  'poolId' | 'inputAllocation' | 'outputAllocation' | 'partyId' | 'grantCid' | 'terms' | 'swapId'
> & { cancelReason: CancelReason | null };
type Attempt = SettlementAttempt<SwapSettlementRequest>;

export function requireSettlementSwap({ requests }: Attempt): SwapSettlementRequest {
  const [request, duplicate] = requests;
  if (!request || duplicate) throw new Error('Expected one request in the swap settlement attempt');
  return request;
}

export async function loadSwapSettlementState(poolId: string, operator: string) {
  const { poolState, configuration } = await loadSettlementPool(operator, poolId);
  return { stateCid: poolState.contractId, configCid: configuration.contractId };
}

function getSwapAmountOut(terms: SwapTerms, { poolContract, poolState, configuration }: SettlementPool) {
  const price = calculateSwapOutput(
    { direction: terms.direction, amountIn: terms.amountIn },
    {
      baseReserve: parseDecimal(poolState.value.baseReserve),
      quoteReserve: parseDecimal(poolState.value.quoteReserve),
      baseDecimals: parseTokenDecimals(poolContract.value.baseToken),
      quoteDecimals: parseTokenDecimals(poolContract.value.quoteToken),
      feeBps: parseFeeBps(configuration),
    },
  );
  if (price.outcome === 'invalid-pool') throw new Error('Cannot price the current pool state');
  // The pool skips a zero output before it prices the swap, where a reserve above the largest Decimal aborts.
  return price.outcome === 'priced' ? price.amountOut : '0';
}

async function loadSettlementDryRun(attempt: Attempt) {
  if (requireSettlementSwap(attempt).cancelReason) return () => [];
  return createSettlementDryRun<SettlementPool, SwapSettlementRequest>(
    await loadSettlementPool(attempt.operator, attempt.poolId),
    ({ terms }) => terms.settlementDeadline,
    (state, { terms, cancelReason }) => {
      if (cancelReason) return { outcome: 'settled', state };
      const amountOut = getSwapAmountOut(terms, state);
      if (isAtLeastMinimum(amountOut, terms.minOut)) return { outcome: 'settled', state };
      return { outcome: 'skipped', reason: isPositiveDecimal(amountOut) ? 'BelowMinOut' : 'OutputNotPositive' };
    },
  );
}

function createSwapSettlementArgument(operator: string, request: SwapSettlementRequest, pool: SettlementPool) {
  const { terms, partyId, grantCid, inputAllocation, outputAllocation } = request;
  const assetArgs = { allocation: EMPTY_EXTRA_ARGS, settlement: EMPTY_EXTRA_ARGS };
  return {
    venueOperator: operator,
    configCid: pool.configuration.contractId,
    stateCid: pool.poolState.contractId,
    requests: [
      {
        accessCid: grantCid,
        request: { trader: partyId, terms, inputAllocation, outputAllocation },
        amountOut: getSwapAmountOut(terms, pool),
        tokenArgs: { input: assetArgs, output: assetArgs },
      },
    ],
    meta: { values: {} },
  };
}

async function submitSettlement(attempt: Attempt): Promise<SettlementSubmission<SwapSettlementResult>> {
  const { operator, poolId, commandId, beginOffset } = attempt;
  const request = requireSettlementSwap(attempt);
  const { inputAllocation, outputAllocation, cancelReason } = request;
  const pool = await loadSettlementPool(operator, poolId);
  const { dvv, delegation, delegationCid, poolContract } = pool;
  const choice = cancelReason ? CANCEL_REQUEST_CHOICE : SETTLE_SWAPS_CHOICE;
  try {
    const args = cancelReason
      ? {
          cancel: {
            venueOperator: operator,
            settlementId: request.swapId,
            allocationCids: [inputAllocation, outputAllocation],
            reason: cancelReason,
            cancelArgs: EMPTY_EXTRA_ARGS,
          },
        }
      : { batch: createSwapSettlementArgument(operator, request, pool) };
    const exercise = createExerciseCommand(delegation, delegationCid, choice, { poolCid: poolId, ...args });
    const disclosedContracts = cancelReason
      ? [toDisclosedContract(poolContract)]
      : await listSettlementDisclosures(pool, ['base', 'quote']);
    const transaction = await operatorLedger.submit([operator], [dvv], [exercise], {
      commandId,
      deduplicationOffset: beginOffset,
      disclosedContracts,
    });
    if (transaction.commandId !== commandId) throw new Error('Unexpected command in settlement response');
    return { outcome: 'submitted' };
  } catch (error) {
    // The engine checks for a committed command through the evidence offset before closing the attempt.
    const result = await findSwapRejection(dvv, beginOffset, request).catch((lookupError: unknown) => {
      throw createRejectionLookupError(error, lookupError);
    });
    if (!result) throw error;
    return { outcome: 'rejected', ledgerOffset: result.ledgerOffset, result };
  }
}

/** The ended grant of a swap to settle, or an inactive allocation of the swap. */
async function findSwapRejection(
  dvv: string,
  beginOffset: number,
  { inputAllocation, outputAllocation, grantCid, cancelReason }: SwapSettlementRequest,
): Promise<Extract<SwapSettlementResult, { ledgerOffset: number }> | undefined> {
  if (!cancelReason) {
    const result = await findGrantRejection(dvv, beginOffset, grantCid);
    if (result) return result;
  }
  for (const contractId of [inputAllocation, outputAllocation]) {
    const proof = await findInactiveContract(dvv, beginOffset, contractId);
    if (proof) return { outcome: 'allocation-inactive', contractId, ledgerOffset: proof.ledgerOffset };
  }
}

function parseSettlement(tx: Transaction, templateId: string, attempt: Attempt): SwapSettlementResult {
  const { operator, poolId } = attempt;
  const request = requireSettlementSwap(attempt);
  const choice = request.cancelReason ? CANCEL_REQUEST_CHOICE : SETTLE_SWAPS_CHOICE;
  const [exercise, duplicate] = getChoiceExercises(tx, templateId, choice);
  if (!exercise || duplicate || exercise.actingParties.length !== 1 || exercise.actingParties[0] !== operator)
    throw new Error('Expected one delegated swap choice by the recorded operator');
  const args = requireObject(exercise.choiceArgument);
  if (args.poolCid !== poolId) throw new Error('Committed settlement differs from the recorded pool');
  const updateId = requireText(tx.updateId);
  const result = requireObject(exercise.exerciseResult);
  if (request.cancelReason) {
    const cancel = requireObject(args.cancel);
    const allocations = requireList(cancel.allocationCids);
    if (
      cancel.venueOperator !== operator ||
      cancel.settlementId !== request.swapId ||
      cancel.reason !== request.cancelReason ||
      allocations.length !== 2 ||
      allocations[0] !== request.inputAllocation ||
      allocations[1] !== request.outputAllocation ||
      Object.keys(result).length !== 0
    )
      throw new Error('Committed cancellation differs from the recorded swap');
    return { outcome: 'returned', updateId };
  }
  const batch = requireObject(args.batch);
  const requests = requireList(batch.requests);
  if (requests.length !== 1) throw new Error('Expected one request in the swap settlement');
  const item = requireObject(requests[0]);
  const recorded = requireObject(item.request);
  if (
    batch.venueOperator !== operator ||
    item.accessCid !== request.grantCid ||
    recorded.trader !== request.partyId ||
    recorded.inputAllocation !== request.inputAllocation ||
    recorded.outputAllocation !== request.outputAllocation ||
    !Value.Check(SwapTerms, recorded.terms) ||
    toSwapSettlementId(recorded.terms) !== request.swapId
  )
    throw new Error('Committed settlement differs from the recorded swap');
  const outcomes = requireList(result.outcomes);
  if (outcomes.length !== 1) throw new Error('Expected one outcome in the swap settlement');
  const { tag, value } = requireObject(outcomes[0]);
  const outcome = requireObject(value);
  const stateCid = requireText(result.stateCid);
  const previousState = requireText(batch.stateCid);
  if (tag === 'Skipped' && stateCid === previousState)
    return {
      outcome: 'skipped',
      updateId,
      stateCid,
      configCid: requireText(batch.configCid),
      reason: parseSkipReason(outcome.reason),
    };
  if (tag !== 'Settled' || stateCid === previousState) throw new Error('Invalid outcome or state in swap settlement');
  const amountOut = parseDecimal(outcome.outcome);
  if (!isPositiveDecimal(amountOut) || decimalToUnits(amountOut) < decimalToUnits(request.terms.minOut))
    throw new Error('Invalid recorded swap payout');
  return { outcome: 'settled', updateId, stateCid, receiptCid: requireText(outcome.receiptCid), amountOut };
}

export const swapSettlementLedger: Required<SettlementLedger<SwapSettlementRequest, SwapSettlementResult>> = {
  loadOperator: () => operatorLedger.loadPrimaryParty(),
  loadLedgerEnd: () => operatorLedger.loadLedgerEnd(),
  loadSettlementDryRun,
  async findSettlement(attempt) {
    const { delegation } = await loadPackages();
    return scanHistory(
      operatorLedger,
      attempt.beginOffset,
      () => ({ scope: 'parties', parties: [attempt.operator] }),
      [delegation.query],
      (tx) => (tx.commandId === attempt.commandId ? parseSettlement(tx, delegation.id, attempt) : undefined),
    );
  },
  submitSettlement,
};
