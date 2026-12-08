import type { LiquidityPreparation, LiquidityRequestTerms } from '@canton-dex/shared';
import { parseCantonError, requireList, requireObject, requireText, toDisclosedContract } from '../canton/helpers.js';
import { scanHistory } from '../canton/history.js';
import {
  createExerciseCommand,
  findArchivedContractOffset,
  getChoiceExercises,
  isContractAbsentAtOffset,
  type Contract,
  type Transaction,
} from '../canton/ledger.js';
import type { GrantRejection, SettlementResult, StoredRequestConfirmation } from '../platform/database.js';
import type { SettlementAttempt, SettlementSubmission } from '../settlements/settlement-engine.js';
import { loadPackages } from '../venue/packages.js';
import { listVenueContracts, loadVenueDvv, loadVenueSynchronizer, operatorLedger } from '../venue/pools.js';
import { listLiquidityTokenDisclosures } from './request-ledger.js';

interface SettlementKind<Quote> {
  choice: string;
  toTerms: (requestId: string, quote: Quote) => LiquidityRequestTerms;
  parseSettlementId: (terms: Record<string, unknown>) => string;
}

interface ConfirmedRequest<Quote> {
  preparation: Pick<LiquidityPreparation<Quote, object, object>, 'requestId' | 'command' | 'quote'>;
  settlementId: string;
  allocations: Pick<StoredRequestConfirmation, 'baseAllocation' | 'quoteAllocation' | 'lpAllocation'>;
}

/** Requires exactly one match for a settlement dependency in the venue's active contracts. */
function requireSingleContract([contract, duplicate]: Contract[]) {
  if (!contract || duplicate) throw new Error('Cannot identify a unique active contract for liquidity settlement');
  return contract;
}

/** Loads the operator's current delegation, pool state and disclosures needed to settle against those reserves. */
async function loadSettlementContracts(operator: string, poolId: string) {
  const [dvv, templates] = await Promise.all([loadVenueDvv(operator), loadPackages()]);
  if (!dvv) throw new Error('The settlement operator lacks venue rights');
  const { delegation, pool, config, state } = templates;
  const contracts = await listVenueContracts(dvv, [delegation, pool, config, state]);
  const delegated = contracts.filter(({ value }) => value.venueOperator === operator);
  const current = delegated.filter(({ value }) => value.poolCid === poolId);
  const delegationContract = requireSingleContract(delegated.filter(({ templateId }) => templateId === delegation.id));
  const poolContract = requireSingleContract(
    contracts.filter((c) => c.templateId === pool.id && c.contractId === poolId),
  );
  const configuration = requireSingleContract(current.filter(({ templateId }) => templateId === config.id));
  const reserves = requireSingleContract(current.filter(({ templateId }) => templateId === state.id));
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
export function createSettlementLedger<Quote>({ choice, toTerms, parseSettlementId }: SettlementKind<Quote>) {
  type Attempt = SettlementAttempt<ConfirmedRequest<Quote>>;

  /** Builds a batch entry from the trader's original grant, quoted terms and confirmed allocations. */
  function toSettlementRequest({ preparation: { command, quote, requestId }, allocations }: ConfirmedRequest<Quote>) {
    const { baseAllocation, quoteAllocation, lpAllocation } = allocations;
    const extraArgs = { context: { values: {} }, meta: { values: {} } };
    const assetArgs = { allocation: extraArgs, settlement: extraArgs };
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
   * Returns the original grant's archive offset or, if its events are unavailable, the offset of a snapshot
   * proving its absence. The engine must check settlement history through that offset before recording a rejection.
   */
  async function findGrantRejection(dvv: string, attempt: Attempt): Promise<GrantRejection | undefined> {
    const { grantContractId: contractId, grantTemplateId, synchronizerId } = attempt.requests[0].preparation.command;
    try {
      const ledgerOffset = await findArchivedContractOffset(operatorLedger.api, contractId, dvv);
      if (ledgerOffset !== undefined) return { outcome: 'grant-archived', contractId, ledgerOffset };
    } catch (error) {
      if (parseCantonError(error).code !== 'CONTRACT_EVENTS_NOT_FOUND') throw error;
      // A pruned grant can only be ruled out from its stakeholder's view on the original synchronizer.
      if ((await loadVenueSynchronizer(dvv)) !== synchronizerId) return undefined;
      const { access } = await loadPackages();
      const templateQuery = access.id === grantTemplateId ? access.query : undefined;
      const ledgerOffset = await operatorLedger.loadLedgerEnd();
      if (
        ledgerOffset >= attempt.beginOffset &&
        (await isContractAbsentAtOffset(operatorLedger.api, dvv, contractId, ledgerOffset, templateQuery))
      )
        return { outcome: 'grant-inactive', contractId, ledgerOffset };
    }
  }

  /** Submits with the attempt's command ID. A failed submit can return rejection evidence for the engine to verify. */
  async function submitSettlement(attempt: Attempt): Promise<SettlementSubmission<GrantRejection>> {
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
      // Even a skipped request fetches its original grant. Expiry can skip it without touching any allocations.
      const result = await findGrantRejection(dvv, attempt);
      if (result) return { outcome: 'rejected', ledgerOffset: result.ledgerOffset, result };
      throw error;
    }
  }

  /** Reads the singleton exercise even when a skipped request produced no creation events. */
  function parseSettlement(tx: Transaction, delegationTemplateId: string, attempt: Attempt): SettlementResult {
    const [exercise, duplicate] = getChoiceExercises(tx, delegationTemplateId, choice);
    if (!exercise || duplicate || exercise.actingParties.length !== 1 || exercise.actingParties[0] !== attempt.operator)
      throw new Error('Expected one delegated liquidity settlement by the recorded operator');
    const args = requireObject(exercise.choiceArgument);
    const batch = requireObject(args.batch);
    const requests = requireList(batch.requests);
    if (requests.length !== attempt.requests.length) throw new Error('Expected one request in the settlement batch');
    const item = requireObject(requests[0]);
    const request = requireObject(item.request);
    const { preparation, allocations, settlementId } = attempt.requests[0];
    const { command } = preparation;
    if (
      args.poolCid !== attempt.poolId ||
      batch.venueOperator !== attempt.operator ||
      item.accessCid !== command.grantContractId ||
      request.trader !== command.partyId ||
      request.baseAllocation !== allocations.baseAllocation ||
      request.quoteAllocation !== allocations.quoteAllocation ||
      request.lpAllocation !== allocations.lpAllocation ||
      parseSettlementId(requireObject(request.terms)) !== settlementId
    )
      throw new Error('Committed liquidity settlement differs from the confirmed request');
    const result = requireObject(exercise.exerciseResult);
    const outcomes = requireList(result.outcomes);
    if (outcomes.length !== requests.length) throw new Error('Expected one settlement outcome per request');
    const { tag, value } = requireObject(outcomes[0]);
    const outcome = requireObject(value);
    const previousStateCid = requireText(batch.stateCid);
    const stateCid = requireText(result.stateCid);
    const updateId = requireText(tx.updateId);
    if (tag === 'Skipped' && stateCid === previousStateCid)
      return { outcome: 'skipped', updateId, reason: requireText(outcome.reason) };
    if (tag === 'Settled' && stateCid !== previousStateCid)
      return { outcome: 'settled', updateId, stateCid, receiptCid: requireText(outcome.receiptCid) };
    throw new Error('Invalid outcome or pool state in liquidity settlement');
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

  return {
    loadOperator: () => operatorLedger.loadPrimaryParty(),
    loadLedgerEnd: () => operatorLedger.loadLedgerEnd(),
    findSettlement,
    submitSettlement,
  };
}
