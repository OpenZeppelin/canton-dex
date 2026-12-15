import {
  calculateSwapOutput,
  decimalToUnits,
  EMPTY_EXTRA_ARGS,
  isPositiveDecimal,
  SwapTerms,
  toSwapSettlementId,
  type CancelReason,
  type SwapRequest,
} from '@canton-dex/shared';
import { Value } from '@sinclair/typebox/value';
import {
  isContractEventsNotFound,
  parseDecimal,
  requireList,
  requireObject,
  requireText,
  toDisclosedContract,
} from '../canton/helpers.js';
import { scanHistory } from '../canton/history.js';
import {
  createExerciseCommand,
  findActiveContractEvent,
  findArchivedContractOffset,
  getChoiceExercises,
  isContractAbsentAtOffset,
  type Contract,
  type Transaction,
} from '../canton/ledger.js';
import { getFactoryCids } from '../liquidity-requests/request-ledger.js';
import type { RequestRejection, SwapSettlementResult } from '../platform/database.js';
import {
  createRejectionLookupError,
  type SettlementAttempt,
  type SettlementLedger,
  type SettlementSubmission,
} from '../settlements/settlement-engine.js';
import { loadPackages } from '../venue/packages.js';
import { listVenueContracts, loadVenueDvv, operatorLedger, parseTokenDecimals } from '../venue/pools.js';

export const SETTLE_SWAPS_CHOICE = 'VenueDelegation_SettleSwaps';
export const CANCEL_REQUEST_CHOICE = 'VenueDelegation_CancelRequest';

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

function requireUniqueSwapContract([contract, duplicate]: readonly Contract[]) {
  if (!contract || duplicate) throw new Error('Cannot identify a unique active contract for swap settlement');
  return contract;
}

async function loadSwapPool(operator: string, poolId: string) {
  const [dvv, { delegation, pool, config, state }] = await Promise.all([loadVenueDvv(operator), loadPackages()]);
  if (!dvv) throw new Error('The settlement operator lacks venue rights');
  const contracts = await listVenueContracts(dvv, [delegation, pool, config, state]);
  const delegated = contracts.filter(({ value }) => value.venueOperator === operator);
  const current = delegated.filter(({ value }) => value.poolCid === poolId);
  return {
    dvv,
    delegation,
    delegationCid: requireUniqueSwapContract(delegated.filter(({ templateId }) => templateId === delegation.id))
      .contractId,
    poolContract: requireUniqueSwapContract(
      contracts.filter(({ templateId, contractId }) => templateId === pool.id && contractId === poolId),
    ),
    configuration: requireUniqueSwapContract(current.filter(({ templateId }) => templateId === config.id)),
    reserves: requireUniqueSwapContract(current.filter(({ templateId }) => templateId === state.id)),
  };
}

type SwapPool = Awaited<ReturnType<typeof loadSwapPool>>;

export async function loadSwapSettlementState(poolId: string, operator: string) {
  const { reserves, configuration } = await loadSwapPool(operator, poolId);
  return { stateCid: reserves.contractId, configCid: configuration.contractId };
}

async function loadSwapDisclosures({ dvv, poolContract, configuration, reserves }: SwapPool) {
  const ids = new Set([
    ...getFactoryCids(configuration, ['base', 'quote'], ['allocationFactory', 'settlementFactory']),
    requireText(reserves.value.baseHoldingCid),
    requireText(reserves.value.quoteHoldingCid),
  ]);
  const disclosures = await Promise.all(
    [...ids].map(async (id) => {
      const event = await findActiveContractEvent(operatorLedger.api, id, dvv, true);
      if (!event?.createdEventBlob) throw new Error('The venue cannot disclose a token contract for swap settlement');
      return toDisclosedContract(event);
    }),
  );
  return [toDisclosedContract(poolContract), toDisclosedContract(configuration), ...disclosures];
}

/** Uses archival evidence or an authoritative snapshot after the attempt's checkpoint. */
async function findInactiveSwapContract(
  dvv: string,
  beginOffset: number,
  contractId: string,
  loadTemplateQuery?: () => Promise<string>,
) {
  try {
    const ledgerOffset = await findArchivedContractOffset(operatorLedger.api, contractId, dvv);
    if (ledgerOffset !== undefined) return { ledgerOffset, archived: true };
  } catch (error) {
    if (!isContractEventsNotFound(error)) throw error;
    const ledgerOffset = await operatorLedger.loadLedgerEnd();
    if (
      ledgerOffset >= beginOffset &&
      (await isContractAbsentAtOffset(operatorLedger.api, dvv, contractId, ledgerOffset, await loadTemplateQuery?.()))
    )
      return { ledgerOffset, archived: false };
  }
}

export async function findSwapGrantRejection(
  dvv: string,
  beginOffset: number,
  contractId: string,
): Promise<(RequestRejection & { outcome: 'grant-archived' | 'grant-inactive' }) | undefined> {
  const proof = await findInactiveSwapContract(
    dvv,
    beginOffset,
    contractId,
    async () => (await loadPackages()).access.query,
  );
  if (proof)
    return {
      outcome: proof.archived ? 'grant-archived' : 'grant-inactive',
      contractId,
      ledgerOffset: proof.ledgerOffset,
    };
}

function createSwapBatch(
  operator: string,
  request: SwapSettlementRequest,
  { poolContract, configuration, reserves }: SwapPool,
) {
  const { terms, partyId, grantCid, inputAllocation, outputAllocation } = request;
  const price = calculateSwapOutput(
    { direction: terms.direction, amountIn: terms.amountIn },
    {
      baseReserve: parseDecimal(reserves.value.baseReserve),
      quoteReserve: parseDecimal(reserves.value.quoteReserve),
      baseDecimals: parseTokenDecimals(poolContract.value.baseToken),
      quoteDecimals: parseTokenDecimals(poolContract.value.quoteToken),
      feeBps: Number(requireText(configuration.value.feeBps)),
    },
  );
  if (price.outcome === 'invalid-pool') throw new Error('Cannot price the current pool state');
  const assetArgs = { allocation: EMPTY_EXTRA_ARGS, settlement: EMPTY_EXTRA_ARGS };
  return {
    venueOperator: operator,
    configCid: configuration.contractId,
    stateCid: reserves.contractId,
    requests: [
      {
        accessCid: grantCid,
        request: { trader: partyId, terms, inputAllocation, outputAllocation },
        amountOut: price.outcome === 'priced' ? price.amountOut : '0',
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
  const pool = await loadSwapPool(operator, poolId);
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
      : { batch: createSwapBatch(operator, request, pool) };
    const exercise = createExerciseCommand(delegation, delegationCid, choice, { poolCid: poolId, ...args });
    const disclosedContracts = cancelReason ? [toDisclosedContract(poolContract)] : await loadSwapDisclosures(pool);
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
    const result = await findSwapGrantRejection(dvv, beginOffset, grantCid);
    if (result) return result;
  }
  for (const contractId of [inputAllocation, outputAllocation]) {
    const proof = await findInactiveSwapContract(dvv, beginOffset, contractId);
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
      reason: requireText(outcome.reason),
    };
  if (tag !== 'Settled' || stateCid === previousState) throw new Error('Invalid outcome or state in swap settlement');
  const amountOut = parseDecimal(outcome.outcome);
  if (!isPositiveDecimal(amountOut) || decimalToUnits(amountOut) < decimalToUnits(request.terms.minOut))
    throw new Error('Invalid recorded swap payout');
  return { outcome: 'settled', updateId, stateCid, receiptCid: requireText(outcome.receiptCid), amountOut };
}

export const swapSettlementLedger: SettlementLedger<SwapSettlementRequest, SwapSettlementResult> = {
  loadOperator: () => operatorLedger.loadPrimaryParty(),
  loadLedgerEnd: () => operatorLedger.loadLedgerEnd(),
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
