import {
  EMPTY_EXTRA_ARGS,
  type CancelReason,
  type LiquidityPreparation,
  type LiquidityRequestTerms,
} from '@canton-dex/shared';
import {
  isContractEventsNotFound,
  ledgerTimeToleranceMs,
  parseDecimal,
  requireList,
  requireObject,
  requireText,
  toDisclosedContract,
} from '../canton/helpers.js';
import { scanHistory } from '../canton/history.js';
import {
  HTTP_DEADLINE_MS,
  createExerciseCommand,
  findActiveContractEvent,
  findArchivedContractOffset,
  getChoiceExercises,
  isContractAbsentAtOffset,
  type Contract,
  type Transaction,
} from '../canton/ledger.js';
import type {
  ClosedSettlementAttempt,
  PoolRequestResult,
  RecordedLiquidityRequest,
  RequestRejection,
} from '../platform/database.js';
import { createSettlementDryRun, type DryRunOutcome } from '../settlements/dry-run.js';
import {
  createRejectionLookupError,
  type SettlementAttempt,
  type SettlementSubmission,
} from '../settlements/settlement-engine.js';
import { loadPackages } from '../venue/packages.js';
import {
  listVenueContracts,
  loadVenueDvv,
  operatorLedger,
  parsePoolLiquidity,
  type PoolLiquidity,
} from '../venue/pools.js';
import { getRequestDeadline } from './helpers.js';
import { listLiquidityTokenDisclosures } from './request-ledger.js';

export const CANCEL_REQUEST_CHOICE = 'VenueDelegation_CancelRequest';

interface SettlementKind<Quote, Terms extends LiquidityRequestTerms> {
  choice: string;
  toTerms: (requestId: string, quote: Quote) => Terms;
  parseSettlementId: (terms: Record<string, unknown>) => string;
  /** The pool's checks of the kind that depend on the pool state, and the state it leaves, run off-ledger. */
  dryRunRequest: (pool: PoolLiquidity, terms: Terms) => DryRunOutcome<PoolLiquidity>;
}

/** A recorded request as the settlement ledger submits it: its preparation, settlement ID and allocations. */
export interface SettlementRequest<Quote> {
  preparation: Pick<LiquidityPreparation<Quote, object, object>, 'requestId' | 'command' | 'quote'>;
  settlementId: string;
  allocations: Pick<RecordedLiquidityRequest, 'baseAllocation' | 'quoteAllocation' | 'lpAllocation'>;
}

/**
 * One request's outcome in a committed settlement: its receipt and the amounts it moved, settled when the settlement
 * took effect, or why the pool skipped it. A deposit's and a withdrawal's outcome both carry the three amounts.
 */
function parseRequestResult(value: unknown, settledAt: string): PoolRequestResult {
  const { tag, value: fields } = requireObject(value);
  const outcome = requireObject(fields);
  if (tag === 'Skipped') return { outcome: 'skipped', reason: requireText(outcome.reason) };
  if (tag !== 'Settled') throw new Error('Invalid request outcome in liquidity settlement');
  const { baseAmount, quoteAmount, lpAmount } = requireObject(outcome.outcome);
  return {
    outcome: 'settled',
    receiptCid: requireText(outcome.receiptCid),
    baseAmount: parseDecimal(baseAmount),
    quoteAmount: parseDecimal(quoteAmount),
    lpAmount: parseDecimal(lpAmount),
    settledAt,
  };
}

/** Requires exactly one match for a settlement dependency in the venue's active contracts. */
function requireSingleContract([contract, duplicate]: Contract[]) {
  if (!contract || duplicate) throw new Error('Cannot identify a unique active contract for liquidity settlement');
  return contract;
}

/** Loads the operator's current delegation and the pool with its current configuration and state. */
async function loadSettlementPool(operator: string, poolId: string) {
  const [dvv, templates] = await Promise.all([loadVenueDvv(operator), loadPackages()]);
  if (!dvv) throw new Error('The settlement operator lacks venue rights');
  const { delegation, pool, config, state } = templates;
  const contracts = await listVenueContracts(dvv, [delegation, pool, config, state]);
  const delegated = contracts.filter(({ value }) => value.venueOperator === operator);
  const current = delegated.filter(({ value }) => value.poolCid === poolId);
  return {
    dvv,
    delegation,
    delegationContract: requireSingleContract(delegated.filter(({ templateId }) => templateId === delegation.id)),
    poolContract: requireSingleContract(contracts.filter((c) => c.templateId === pool.id && c.contractId === poolId)),
    configuration: requireSingleContract(current.filter(({ templateId }) => templateId === config.id)),
    reserves: requireSingleContract(current.filter(({ templateId }) => templateId === state.id)),
  };
}

/** Loads the operator's current delegation, pool state and disclosures needed to settle against those reserves. */
async function loadSettlementContracts(operator: string, poolId: string) {
  const { dvv, delegation, delegationContract, poolContract, configuration, reserves } = await loadSettlementPool(
    operator,
    poolId,
  );
  const disclosures = await listLiquidityTokenDisclosures(
    dvv,
    configuration,
    ['allocationFactory', 'settlementFactory'],
    'The venue cannot disclose a liquidity token contract',
    [requireText(reserves.value.baseHoldingCid), requireText(reserves.value.quoteHoldingCid)],
  );
  return {
    dvv,
    delegation,
    delegationCid: delegationContract.contractId,
    configCid: configuration.contractId,
    stateCid: reserves.contractId,
    disclosedContracts: [toDisclosedContract(poolContract), toDisclosedContract(configuration), ...disclosures],
  };
}

/** Builds the ledger adapter that submits and recognizes settlements for one liquidity choice. */
export function createSettlementLedger<
  Quote extends { settlementDeadline: string },
  Terms extends LiquidityRequestTerms,
>({ choice, toTerms, parseSettlementId, dryRunRequest }: SettlementKind<Quote, Terms>) {
  type Attempt = SettlementAttempt<SettlementRequest<Quote>>;

  /** Dry-runs requests from the pool's current state and their signed terms, as the pool settles them. */
  async function loadSettlementDryRun({ operator, poolId }: Attempt) {
    const { poolContract, reserves } = await loadSettlementPool(operator, poolId);
    return createSettlementDryRun<PoolLiquidity, SettlementRequest<Quote>>(
      parsePoolLiquidity(poolContract.value, reserves),
      getRequestDeadline,
      (state, { preparation }) => dryRunRequest(state, toTerms(preparation.requestId, preparation.quote)),
    );
  }

  /** Builds a batch entry from the trader's original grant, quoted terms and recorded allocations. */
  function toSettlementRequest({ preparation: { command, quote, requestId }, allocations }: SettlementRequest<Quote>) {
    const { baseAllocation, quoteAllocation, lpAllocation } = allocations;
    const assetArgs = { allocation: EMPTY_EXTRA_ARGS, settlement: EMPTY_EXTRA_ARGS };
    return {
      accessCid: command.grantContractId,
      request: {
        trader: command.partyId,
        terms: toTerms(requestId, quote),
        baseAllocation,
        quoteAllocation,
        lpAllocation,
      },
      tokenArgs: { base: assetArgs, quote: assetArgs, lp: assetArgs },
    };
  }

  /**
   * Returns the original grant's archive offset or, if its events are unavailable, the offset of a snapshot proving its
   * absence. The engine must check settlement history through that offset before recording a rejection.
   */
  async function findGrantRejection(
    dvv: string,
    { grantContractId: contractId, grantTemplateId }: SettlementRequest<Quote>['preparation']['command'],
    beginOffset: number,
  ): Promise<RequestRejection | undefined> {
    try {
      const ledgerOffset = await findArchivedContractOffset(operatorLedger.api, contractId, dvv);
      if (ledgerOffset !== undefined) return { outcome: 'grant-archived', contractId, ledgerOffset };
    } catch (error) {
      if (!isContractEventsNotFound(error)) throw error;
      // A pruned grant can only be ruled out from its stakeholder's snapshot.
      const { access } = await loadPackages();
      const templateQuery = access.id === grantTemplateId ? access.query : undefined;
      const ledgerOffset = await operatorLedger.loadLedgerEnd();
      if (
        ledgerOffset >= beginOffset &&
        (await isContractAbsentAtOffset(operatorLedger.api, dvv, contractId, ledgerOffset, templateQuery))
      )
        return { outcome: 'grant-inactive', contractId, ledgerOffset };
    }
  }

  /**
   * Returns the archive of one of the request's allocations while every submission of the attempt had to read it: the
   * pool skips an expired request without reading its allocations, so the check leaves room for a submission the
   * participant received before it times out and interpreted up to the ledger time tolerance later. A failed lookup is
   * no evidence.
   */
  async function findAllocationRejection(
    dvv: string,
    { preparation: { quote }, allocations }: SettlementRequest<Quote>,
  ): Promise<RequestRejection | undefined> {
    if (Date.now() + HTTP_DEADLINE_MS + ledgerTimeToleranceMs >= Date.parse(quote.settlementDeadline)) return;
    const { baseAllocation, quoteAllocation, lpAllocation } = allocations;
    for (const contractId of [baseAllocation, quoteAllocation, lpAllocation]) {
      const ledgerOffset = await findArchivedContractOffset(operatorLedger.api, contractId, dvv).catch(() => undefined);
      if (ledgerOffset !== undefined) return { outcome: 'allocation-archived', contractId, ledgerOffset };
    }
  }

  /** The rejection of each request of the attempt that has one, by request ID. */
  async function findRequestRejections(
    dvv: string,
    requests: readonly SettlementRequest<Quote>[],
    beginOffset: number,
  ): Promise<Record<string, RequestRejection>> {
    // Even a skipped request fetches its original grant, so one ended grant aborts the whole attempt.
    const grants = new Map(requests.map(({ preparation: { command } }) => [command.grantContractId, command]));
    const grantRejections = new Map(
      await Promise.all(
        [...grants].map(async ([id, command]) => [id, await findGrantRejection(dvv, command, beginOffset)] as const),
      ),
    );
    const rejections = await Promise.all(
      requests.map(async (request) => {
        const { requestId, command } = request.preparation;
        const rejection = grantRejections.get(command.grantContractId) ?? (await findAllocationRejection(dvv, request));
        return rejection ? [[requestId, rejection] as const] : [];
      }),
    );
    return Object.fromEntries(rejections.flat());
  }

  /**
   * Submits with the attempt's command ID. A failed submit returns the rejections of its requests, an ended grant or an
   * archived allocation, if any, for the engine to verify; the attempt's other requests go back to the queue.
   */
  async function submitSettlement(attempt: Attempt): Promise<SettlementSubmission<ClosedSettlementAttempt>> {
    const { operator, poolId, requests, commandId, beginOffset } = attempt;
    const { dvv, delegation, delegationCid, configCid, stateCid, disclosedContracts } = await loadSettlementContracts(
      operator,
      poolId,
    );
    const exercise = createExerciseCommand(delegation, delegationCid, choice, {
      poolCid: poolId,
      batch: {
        venueOperator: operator,
        configCid,
        stateCid,
        requests: requests.map(toSettlementRequest),
        meta: { values: {} },
      },
    });
    try {
      const transaction = await operatorLedger.submit([operator], [dvv], [exercise], {
        commandId,
        deduplicationOffset: beginOffset,
        disclosedContracts,
      });
      if (transaction.commandId !== commandId) throw new Error('Unexpected command in liquidity settlement response');
      return { outcome: 'submitted' };
    } catch (error) {
      const requestResults = await findRequestRejections(dvv, requests, beginOffset).catch((lookupError: unknown) => {
        throw createRejectionLookupError(error, lookupError);
      });
      const offsets = Object.values(requestResults).map(({ ledgerOffset }) => ledgerOffset);
      if (offsets.length === 0) throw error;
      const ledgerOffset = Math.max(...offsets);
      return { outcome: 'rejected', ledgerOffset, result: { outcome: 'rejected', ledgerOffset, requestResults } };
    }
  }

  /** Whether a committed settlement entry carries the request's grant, trader, allocations and terms. */
  function isSameSettlementRequest(
    item: Record<string, unknown>,
    { preparation: { command }, allocations, settlementId }: SettlementRequest<Quote>,
  ) {
    const request = requireObject(item.request);
    return (
      item.accessCid === command.grantContractId &&
      request.trader === command.partyId &&
      request.baseAllocation === allocations.baseAllocation &&
      request.quoteAllocation === allocations.quoteAllocation &&
      request.lpAllocation === allocations.lpAllocation &&
      parseSettlementId(requireObject(request.terms)) === settlementId
    );
  }

  /** Reads the singleton exercise even when every request was skipped and nothing was created. */
  function parseSettlement(tx: Transaction, delegationTemplateId: string, attempt: Attempt): ClosedSettlementAttempt {
    const [exercise, duplicate] = getChoiceExercises(tx, delegationTemplateId, choice);
    if (!exercise || duplicate || exercise.actingParties.length !== 1 || exercise.actingParties[0] !== attempt.operator)
      throw new Error('Expected one delegated liquidity settlement by the recorded operator');
    const args = requireObject(exercise.choiceArgument);
    const batch = requireObject(args.batch);
    const items = requireList(batch.requests);
    if (
      args.poolCid !== attempt.poolId ||
      batch.venueOperator !== attempt.operator ||
      items.length !== attempt.requests.length ||
      !attempt.requests.every((request, index) => isSameSettlementRequest(requireObject(items[index]), request))
    )
      throw new Error('Committed liquidity settlement differs from the recorded requests');
    const result = requireObject(exercise.exerciseResult);
    const outcomes = requireList(result.outcomes);
    if (outcomes.length !== items.length) throw new Error('Expected one settlement outcome per request');
    const settledAt = requireText(tx.effectiveAt);
    const requestResults = Object.fromEntries(
      attempt.requests.map(({ preparation }, index) => [
        preparation.requestId,
        parseRequestResult(outcomes[index], settledAt),
      ]),
    );
    const stateCid = requireText(result.stateCid);
    const settled = Object.values(requestResults).some(({ outcome }) => outcome === 'settled');
    // The pool replaces its state exactly when it settles a request.
    if (settled === (stateCid === requireText(batch.stateCid)))
      throw new Error('Invalid pool state in liquidity settlement');
    return { outcome: 'committed', updateId: requireText(tx.updateId), stateCid, requestResults };
  }

  /** Scans the operator's history from the attempt's checkpoint for the outcome of its recorded command. */
  async function findSettlement(attempt: Attempt) {
    const { delegation } = await loadPackages();
    return scanHistory(
      operatorLedger,
      attempt.beginOffset,
      () => ({ scope: 'parties', parties: [attempt.operator] }),
      [delegation.query],
      (tx) => (tx.commandId === attempt.commandId ? parseSettlement(tx, delegation.id, attempt) : undefined),
    );
  }

  /**
   * Cancels the request's allocations that are still active with the reason, which returns the trader's funds. Does
   * nothing when none is active, after an earlier cancel or the trader's own withdrawal past the deadline.
   */
  async function returnRequestFunds(
    poolId: string,
    { settlementId, allocations }: SettlementRequest<Quote>,
    reason: CancelReason,
  ) {
    const operator = await operatorLedger.loadPrimaryParty();
    const { dvv, delegation, delegationCid, disclosedContracts } = await loadSettlementContracts(operator, poolId);
    const { baseAllocation, quoteAllocation, lpAllocation } = allocations;
    const allocationCids = [baseAllocation, quoteAllocation, lpAllocation];
    const active = await Promise.all(allocationCids.map((id) => findActiveContractEvent(operatorLedger.api, id, dvv)));
    const remaining = allocationCids.filter((_, index) => active[index]);
    if (remaining.length === 0) return;
    const cancel = {
      venueOperator: operator,
      settlementId,
      allocationCids: remaining,
      reason,
      cancelArgs: EMPTY_EXTRA_ARGS,
    };
    const exercise = createExerciseCommand(delegation, delegationCid, CANCEL_REQUEST_CHOICE, {
      poolCid: poolId,
      cancel,
    });
    await operatorLedger.submit([operator], [dvv], [exercise], { disclosedContracts });
  }

  return {
    loadOperator: () => operatorLedger.loadPrimaryParty(),
    loadLedgerEnd: () => operatorLedger.loadLedgerEnd(),
    loadSettlementDryRun,
    findSettlement,
    submitSettlement,
    returnRequestFunds,
  };
}
