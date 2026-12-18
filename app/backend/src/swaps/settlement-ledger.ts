import {
  calculateSwapOutput,
  decimalToUnits,
  EMPTY_EXTRA_ARGS,
  isAtLeastMinimum,
  isSameAmount,
  SwapTerms,
  toSwapSettlementId,
  unitsToDecimal,
  type CancelReason,
  type SwapPricingPool,
  type SwapRequest,
} from '@canton-dex/shared';
import { Value } from '@sinclair/typebox/value';
import {
  ledgerTimeToleranceMs,
  parseDecimal,
  requireList,
  requireObject,
  requireText,
  toDisclosedContract,
} from '../canton/helpers.js';
import { scanHistory } from '../canton/history.js';
import { HTTP_DEADLINE_MS, createExerciseCommand, getChoiceExercises, type Transaction } from '../canton/ledger.js';
import type { ClosedSwapAttempt, SwapSettlementResult } from '../platform/database.js';
import { createSettlementDryRun, type DryRunOutcome } from '../settlements/dry-run.js';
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

function getSwapCancellation({ requests }: Attempt) {
  const cancellation = requests.find(({ cancelReason }) => cancelReason);
  if (!requests.length || (cancellation && requests.length !== 1))
    throw new Error('Expected swaps to settle or one swap to cancel');
  return cancellation;
}

export const canExpireDuringSubmission = ({ settlementDeadline }: SwapTerms) =>
  Date.now() + HTTP_DEADLINE_MS + ledgerTimeToleranceMs >= Date.parse(settlementDeadline);

export async function loadSwapSettlementState(poolId: string, operator: string) {
  const { poolState, configuration } = await loadSettlementPool(operator, poolId);
  return { stateCid: poolState.contractId, configCid: configuration.contractId };
}

function getSwapPricingPool({ poolContract, poolState, configuration }: SettlementPool): SwapPricingPool {
  return {
    baseReserve: parseDecimal(poolState.value.baseReserve),
    quoteReserve: parseDecimal(poolState.value.quoteReserve),
    baseDecimals: parseTokenDecimals(poolContract.value.baseToken),
    quoteDecimals: parseTokenDecimals(poolContract.value.quoteToken),
    feeBps: parseFeeBps(configuration),
  };
}

function priceSwap(state: SwapPricingPool, terms: SwapTerms): DryRunOutcome<SwapPricingPool> & { amountOut: string } {
  const price = calculateSwapOutput(terms, state);
  if (price.outcome === 'invalid-pool') throw new Error('Cannot price the current pool state');
  // The pool skips a zero output before it prices the swap, where a reserve above the largest Decimal aborts.
  if (price.outcome !== 'priced') return { outcome: 'skipped', reason: 'OutputNotPositive', amountOut: '0' };
  const { amountOut } = price;
  if (!isAtLeastMinimum(amountOut, terms.minOut)) return { outcome: 'skipped', reason: 'BelowMinOut', amountOut };
  const baseIn = terms.direction === 'BaseToQuote';
  const input = decimalToUnits(terms.amountIn);
  const output = decimalToUnits(amountOut);
  return {
    outcome: 'settled',
    amountOut,
    state: {
      ...state,
      baseReserve: unitsToDecimal(decimalToUnits(state.baseReserve) + (baseIn ? input : -output)),
      quoteReserve: unitsToDecimal(decimalToUnits(state.quoteReserve) + (baseIn ? -output : input)),
    },
  };
}

async function loadSettlementDryRun(attempt: Attempt) {
  if (getSwapCancellation(attempt)) return () => [];
  return createSettlementDryRun<SwapPricingPool, SwapSettlementRequest>(
    getSwapPricingPool(await loadSettlementPool(attempt.operator, attempt.poolId)),
    ({ terms }) => terms.settlementDeadline,
    (state, { terms }) => priceSwap(state, terms),
  );
}

function createSwapSettlementArgument({ operator, requests }: Attempt, pool: SettlementPool) {
  const assetArgs = { allocation: EMPTY_EXTRA_ARGS, settlement: EMPTY_EXTRA_ARGS };
  let state = getSwapPricingPool(pool);
  return {
    venueOperator: operator,
    configCid: pool.configuration.contractId,
    stateCid: pool.poolState.contractId,
    requests: requests.map(({ terms, partyId, grantCid, inputAllocation, outputAllocation }) => {
      const price = priceSwap(state, terms);
      if (price.outcome === 'settled' && Date.parse(terms.settlementDeadline) > Date.now()) state = price.state;
      return {
        accessCid: grantCid,
        request: { trader: partyId, terms, inputAllocation, outputAllocation },
        amountOut: price.amountOut,
        tokenArgs: { input: assetArgs, output: assetArgs },
      };
    }),
    meta: { values: {} },
  };
}

async function submitSettlement(attempt: Attempt): Promise<SettlementSubmission<ClosedSwapAttempt>> {
  const { operator, poolId, commandId, beginOffset } = attempt;
  const cancellation = getSwapCancellation(attempt);
  const pool = await loadSettlementPool(operator, poolId);
  const { dvv, delegation, delegationCid, poolContract } = pool;
  const choice = cancellation ? CANCEL_REQUEST_CHOICE : SETTLE_SWAPS_CHOICE;
  try {
    const disclosedContracts = cancellation
      ? [toDisclosedContract(poolContract)]
      : await listSettlementDisclosures(pool, ['base', 'quote']);
    const args = cancellation
      ? {
          cancel: {
            venueOperator: operator,
            settlementId: cancellation.swapId,
            allocationCids: [cancellation.inputAllocation, cancellation.outputAllocation],
            reason: cancellation.cancelReason,
            cancelArgs: EMPTY_EXTRA_ARGS,
          },
        }
      : { batch: createSwapSettlementArgument(attempt, pool) };
    const exercise = createExerciseCommand(delegation, delegationCid, choice, { poolCid: poolId, ...args });
    const transaction = await operatorLedger.submit([operator], [dvv], [exercise], {
      commandId,
      deduplicationOffset: beginOffset,
      disclosedContracts,
    });
    if (transaction.commandId !== commandId) throw new Error('Unexpected command in settlement response');
    return { outcome: 'submitted' };
  } catch (error) {
    // The engine checks for a committed command through the evidence offset before closing the attempt.
    const requestResults = await findSwapRejections(dvv, attempt).catch((lookupError: unknown) => {
      throw createRejectionLookupError(error, lookupError);
    });
    const offsets = Object.values(requestResults).map(({ ledgerOffset }) => ledgerOffset);
    if (!offsets.length) throw error;
    return { outcome: 'rejected', ledgerOffset: Math.max(...offsets), result: { outcome: 'rejected', requestResults } };
  }
}

async function findSwapRejections(dvv: string, { beginOffset, requests }: Attempt) {
  const grants = new Set(requests.filter((request) => !request.cancelReason).map((request) => request.grantCid));
  const rejections = new Map(
    await Promise.all([...grants].map(async (id) => [id, await findGrantRejection(dvv, beginOffset, id)] as const)),
  );
  const results = await Promise.all(
    requests.map(async (request) => {
      const rejection = rejections.get(request.grantCid) ?? (await findAllocationRejection(dvv, beginOffset, request));
      return rejection ? [[request.inputAllocation, rejection] as const] : [];
    }),
  );
  return Object.fromEntries(results.flat());
}

async function findAllocationRejection(
  dvv: string,
  beginOffset: number,
  { inputAllocation, outputAllocation, terms, cancelReason }: SwapSettlementRequest,
) {
  // An expired swap skips both allocations. Cancellation always reads them.
  if (!cancelReason && canExpireDuringSubmission(terms)) return;
  for (const contractId of [inputAllocation, outputAllocation]) {
    const proof = await findInactiveContract(dvv, beginOffset, contractId);
    if (proof) return { outcome: 'allocation-inactive' as const, contractId, ledgerOffset: proof.ledgerOffset };
  }
}

function parseSettlement(tx: Transaction, templateId: string, attempt: Attempt): ClosedSwapAttempt {
  const { operator, poolId } = attempt;
  const request = getSwapCancellation(attempt);
  const choice = request ? CANCEL_REQUEST_CHOICE : SETTLE_SWAPS_CHOICE;
  const [exercise, duplicate] = getChoiceExercises(tx, templateId, choice);
  if (!exercise || duplicate || exercise.actingParties.length !== 1 || exercise.actingParties[0] !== operator)
    throw new Error('Expected one delegated swap choice by the recorded operator');
  const args = requireObject(exercise.choiceArgument);
  if (args.poolCid !== poolId) throw new Error('Committed settlement differs from the recorded pool');
  const updateId = requireText(tx.updateId);
  const result = requireObject(exercise.exerciseResult);
  if (request) {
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
    return { outcome: 'committed', requestResults: { [request.inputAllocation]: { outcome: 'returned', updateId } } };
  }
  const batch = requireObject(args.batch);
  const items = requireList(batch.requests);
  const outcomes = requireList(result.outcomes);
  if (batch.venueOperator !== operator || items.length !== attempt.requests.length || outcomes.length !== items.length)
    throw new Error('Expected one swap and outcome per recorded request');
  const stateCid = requireText(result.stateCid);
  const previousState = requireText(batch.stateCid);
  const configCid = requireText(batch.configCid);
  const lastSettled = outcomes.findLastIndex((outcome) => requireObject(outcome).tag === 'Settled');
  if ((lastSettled === -1) !== (stateCid === previousState)) throw new Error('Invalid pool state in swap settlement');
  const requestResults: Record<string, SwapSettlementResult> = {};
  for (const [index, swap] of attempt.requests.entries()) {
    const item = requireObject(items[index]);
    const recorded = requireObject(item.request);
    if (
      item.accessCid !== swap.grantCid ||
      recorded.trader !== swap.partyId ||
      recorded.inputAllocation !== swap.inputAllocation ||
      recorded.outputAllocation !== swap.outputAllocation ||
      !Value.Check(SwapTerms, recorded.terms) ||
      toSwapSettlementId(recorded.terms) !== swap.swapId
    )
      throw new Error('Committed settlement differs from the recorded swap');
    const { tag, value } = requireObject(outcomes[index]);
    const outcome = requireObject(value);
    if (tag === 'Skipped') {
      requestResults[swap.inputAllocation] = {
        outcome: 'skipped',
        updateId,
        stateCid: index > lastSettled ? stateCid : previousState,
        configCid,
        reason: parseSkipReason(outcome.reason),
      };
      continue;
    }
    if (tag !== 'Settled') throw new Error('Invalid outcome in swap settlement');
    const amountOut = parseDecimal(outcome.outcome);
    if (!isAtLeastMinimum(amountOut, swap.terms.minOut) || !isSameAmount(amountOut, requireText(item.amountOut)))
      throw new Error('Invalid recorded swap payout');
    const receiptCid = requireText(outcome.receiptCid);
    requestResults[swap.inputAllocation] = { outcome: 'settled', updateId, stateCid, receiptCid, amountOut };
  }
  return { outcome: 'committed', requestResults };
}

export const swapSettlementLedger: Required<SettlementLedger<SwapSettlementRequest, ClosedSwapAttempt>> = {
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
