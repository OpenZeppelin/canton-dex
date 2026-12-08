import { DepositTerms, toDepositSettlementId, toDepositTerms, type DepositPreparation } from '@canton-dex/shared';
import { Value } from '@sinclair/typebox/value';
import { requireList, requireObject, requireText, toDisclosedContract } from '../canton/helpers.js';
import { scanHistory } from '../canton/history.js';
import {
  createExerciseCommand,
  findArchivedContractOffset,
  getChoiceExercises,
  type Contract,
  type Transaction,
} from '../canton/ledger.js';
import { listLiquidityTokenDisclosures } from '../liquidity-requests/request-ledger.js';
import type { GrantArchivedOutcome, SettlementResult, StoredRequestConfirmation } from '../platform/database.js';
import { loadPackages } from '../venue/packages.js';
import { listVenueContracts, loadVenueDvv, operatorLedger } from '../venue/pools.js';

export const SETTLE_DEPOSITS_CHOICE = 'VenueDelegation_SettleDeposits';

interface ConfirmedDeposit {
  preparation: Pick<DepositPreparation, 'requestId' | 'command' | 'quote'>;
  settlementId: string;
  allocations: Pick<StoredRequestConfirmation, 'baseAllocation' | 'quoteAllocation' | 'lpAllocation'>;
}

export interface SettlementAttempt {
  poolId: string;
  deposits: readonly [ConfirmedDeposit];
  operator: string;
  commandId: string;
  beginOffset: number;
}

function requireSingleContract([contract, duplicate]: Contract[]) {
  if (!contract || duplicate) throw new Error('Cannot identify a unique active contract for deposit settlement');
  return contract;
}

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
    'The venue cannot disclose a deposit token contract',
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

function toSettlementRequest({ preparation: { command, quote, requestId }, allocations }: ConfirmedDeposit) {
  const { baseAllocation, quoteAllocation, lpAllocation } = allocations;
  const extraArgs = { context: { values: {} }, meta: { values: {} } };
  const assetArgs = { allocation: extraArgs, settlement: extraArgs };
  return {
    accessCid: command.grantContractId,
    request: {
      trader: command.partyId,
      terms: toDepositTerms(requestId, quote),
      baseAllocation,
      quoteAllocation,
      lpAllocation,
    },
    tokenArgs: { base: assetArgs, quote: assetArgs, lp: assetArgs },
  };
}

async function submitSettlement(attempt: SettlementAttempt): Promise<{ outcome: 'submitted' } | GrantArchivedOutcome> {
  const { operator, poolId, deposits, commandId, beginOffset } = attempt;
  const { dvv, delegation, delegationCid, configCid, stateCid, disclosedContracts } = await loadSettlementContracts(
    operator,
    poolId,
  );
  const exercise = createExerciseCommand(delegation, delegationCid, SETTLE_DEPOSITS_CHOICE, {
    poolCid: poolId,
    batch: {
      venueOperator: operator,
      configCid,
      stateCid,
      requests: deposits.map(toSettlementRequest),
      meta: { values: {} },
    },
  });
  try {
    const transaction = await operatorLedger.submit([operator], [dvv], [exercise], {
      commandId,
      deduplicationOffset: beginOffset,
      disclosedContracts,
    });
    if (transaction.commandId !== commandId) throw new Error('Unexpected command in deposit settlement response');
    return { outcome: 'submitted' };
  } catch (error) {
    // Even a skipped deposit fetches its original grant. Expiry can skip it without touching any allocations.
    const contractId = deposits[0].preparation.command.grantContractId;
    const ledgerOffset = await findArchivedContractOffset(operatorLedger.api, contractId, dvv);
    if (ledgerOffset !== undefined) return { outcome: 'grant-archived', contractId, ledgerOffset };
    throw error;
  }
}

/** Reads the singleton exercise even when a skipped deposit produced no creation events. */
function parseSettlement(tx: Transaction, delegationTemplateId: string, attempt: SettlementAttempt): SettlementResult {
  const [exercise, duplicate] = getChoiceExercises(tx, delegationTemplateId, SETTLE_DEPOSITS_CHOICE);
  if (!exercise || duplicate || exercise.actingParties.length !== 1 || exercise.actingParties[0] !== attempt.operator)
    throw new Error('Expected one delegated deposit settlement by the recorded operator');
  const args = requireObject(exercise.choiceArgument);
  const batch = requireObject(args.batch);
  const requests = requireList(batch.requests);
  const item = requireObject(requests[0]);
  const request = requireObject(item.request);
  const terms = request.terms;
  const { preparation, allocations, settlementId } = attempt.deposits[0];
  const { command } = preparation;
  if (
    requests.length !== attempt.deposits.length ||
    args.poolCid !== attempt.poolId ||
    batch.venueOperator !== attempt.operator ||
    item.accessCid !== command.grantContractId ||
    request.trader !== command.partyId ||
    request.baseAllocation !== allocations.baseAllocation ||
    request.quoteAllocation !== allocations.quoteAllocation ||
    request.lpAllocation !== allocations.lpAllocation ||
    !Value.Check(DepositTerms, terms) ||
    toDepositSettlementId(terms) !== settlementId
  )
    throw new Error('Committed deposit settlement differs from the confirmed request');
  const result = requireObject(exercise.exerciseResult);
  const outcomes = requireList(result.outcomes);
  if (outcomes.length !== requests.length) throw new Error('Expected one settlement outcome per deposit');
  const { tag, value } = requireObject(outcomes[0]);
  const outcome = requireObject(value);
  const previousStateCid = requireText(batch.stateCid);
  const stateCid = requireText(result.stateCid);
  const updateId = requireText(tx.updateId);
  if (tag === 'Skipped' && stateCid === previousStateCid)
    return { outcome: 'skipped', updateId, reason: requireText(outcome.reason) };
  if (tag === 'Settled' && stateCid !== previousStateCid)
    return { outcome: 'settled', updateId, stateCid, receiptCid: requireText(outcome.receiptCid) };
  throw new Error('Invalid outcome or pool state in deposit settlement');
}

async function findSettlement(attempt: SettlementAttempt) {
  const { delegation } = await loadPackages();
  return scanHistory(
    operatorLedger,
    attempt.beginOffset,
    () => ({ scope: 'parties', parties: [attempt.operator] }),
    [delegation.query],
    (tx) => (tx.commandId === attempt.commandId ? parseSettlement(tx, delegation.id, attempt) : undefined),
  );
}

export const settlementLedger = {
  loadOperator: () => operatorLedger.loadPrimaryParty(),
  loadLedgerEnd: () => operatorLedger.loadLedgerEnd(),
  findSettlement,
  submitSettlement,
};
