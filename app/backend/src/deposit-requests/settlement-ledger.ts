import { DepositTerms, toDepositSettlementId, toDepositTerms } from '@canton-dex/shared';
import { Value } from '@sinclair/typebox/value';
import { requireList, requireObject, requireText, toDisclosedContract } from '../canton/helpers.js';
import { scanHistory } from '../canton/history.js';
import { createExerciseCommand, loadContractEvents, type Contract, type Transaction } from '../canton/ledger.js';
import type {
  GrantArchivedOutcome,
  SettlementResult,
  StoredDepositConfirmation,
  StoredDepositPreparation,
} from '../platform/database.js';
import { loadPackages } from '../venue/packages.js';
import { listVenueContracts, loadVenueDvv, operatorLedger } from '../venue/pools.js';
import { listDepositTokenDisclosures } from './deposit-ledger.js';

export const SETTLE_DEPOSITS_CHOICE = 'VenueDelegation_SettleDeposits';

export interface SettlementAttempt {
  poolId: string;
  preparation: StoredDepositPreparation;
  confirmation: StoredDepositConfirmation;
  operator: string;
  commandId: string;
  beginOffset: number;
}

function requireSingleContract([contract, duplicate]: Contract[]) {
  if (!contract || duplicate) throw new Error('Cannot identify a unique active contract for deposit settlement');
  return contract;
}

async function submitSettlement({
  operator,
  poolId,
  preparation,
  confirmation,
  commandId,
  beginOffset,
}: SettlementAttempt): Promise<{ outcome: 'submitted' } | GrantArchivedOutcome> {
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
  const disclosures = await listDepositTokenDisclosures(
    dvv,
    configuration,
    ['allocationFactory', 'settlementFactory'],
    [requireText(reserves.value.baseHoldingCid), requireText(reserves.value.quoteHoldingCid)],
  );
  const { command, quote, requestId } = preparation.preparation;
  const { baseAllocation, quoteAllocation, lpAllocation } = confirmation;
  const meta = { values: {} };
  const extraArgs = { context: { values: {} }, meta };
  const assetArgs = { allocation: extraArgs, settlement: extraArgs };
  const item = {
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
  const exercise = createExerciseCommand(delegation, delegationContract.contractId, SETTLE_DEPOSITS_CHOICE, {
    poolCid: poolId,
    batch: {
      venueOperator: operator,
      configCid: configuration.contractId,
      stateCid: reserves.contractId,
      requests: [item],
      meta,
    },
  });
  try {
    const transaction = await operatorLedger.submit([operator], [dvv], [exercise], {
      commandId,
      deduplicationOffset: beginOffset,
      disclosedContracts: [toDisclosedContract(poolContract), toDisclosedContract(configuration), ...disclosures],
    });
    if (transaction.commandId !== commandId) throw new Error('Unexpected command in deposit settlement response');
    return { outcome: 'submitted' };
  } catch (error) {
    // Even a skipped deposit fetches its original grant. Expiry can skip it without touching any allocations.
    const events = await loadContractEvents(operatorLedger.api, item.accessCid, dvv);
    const event = events.archived?.archivedEvent;
    if (event?.contractId === item.accessCid && Number.isSafeInteger(event.offset) && event.offset > 0)
      return { outcome: 'grant-archived', contractId: item.accessCid, ledgerOffset: event.offset };
    throw error;
  }
}

/** Reads the singleton exercise even when a skipped deposit produced no creation events. */
function parseSettlement(tx: Transaction, delegationTemplateId: string, attempt: SettlementAttempt): SettlementResult {
  const [exercise, duplicate] = tx.events.flatMap((event) =>
    'ExercisedEvent' in event &&
    event.ExercisedEvent.templateId === delegationTemplateId &&
    event.ExercisedEvent.choice === SETTLE_DEPOSITS_CHOICE
      ? [event.ExercisedEvent]
      : [],
  );
  if (!exercise || duplicate || exercise.actingParties.length !== 1 || exercise.actingParties[0] !== attempt.operator)
    throw new Error('Expected one delegated deposit settlement by the recorded operator');
  const args = requireObject(exercise.choiceArgument);
  const batch = requireObject(args.batch);
  const requests = requireList(batch.requests);
  const item = requireObject(requests[0]);
  const request = requireObject(item.request);
  const terms = request.terms;
  const { preparation, confirmation } = attempt;
  const { command } = preparation.preparation;
  if (
    requests.length !== 1 ||
    args.poolCid !== attempt.poolId ||
    batch.venueOperator !== attempt.operator ||
    item.accessCid !== command.grantContractId ||
    request.trader !== command.partyId ||
    request.baseAllocation !== confirmation.baseAllocation ||
    request.quoteAllocation !== confirmation.quoteAllocation ||
    request.lpAllocation !== confirmation.lpAllocation ||
    !Value.Check(DepositTerms, terms) ||
    toDepositSettlementId(terms) !== preparation.settlementId
  )
    throw new Error('Committed deposit settlement differs from the confirmed request');
  const result = requireObject(exercise.exerciseResult);
  const outcomes = requireList(result.outcomes);
  if (outcomes.length !== 1) throw new Error('Expected one outcome for a single deposit');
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
