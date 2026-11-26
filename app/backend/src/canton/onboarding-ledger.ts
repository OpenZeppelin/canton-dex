import { isDeepStrictEqual } from 'node:util';
import { HttpError } from '../platform/errors.js';
import { create, exercise, requireObject, requireText, type Transaction } from './ledger.js';
import { packages, type Packages } from './packages.js';
import { delegatedPools, operatorLedger } from './pools.js';

const GRANT_CHOICE = 'VenueDelegation_GrantPoolAccess';

export interface Issuance {
  readonly updateId: string;
  readonly attestationId: string;
  readonly grants: { poolId: string; contractId: string; issuer: string }[];
}

export interface OnboardingLedger {
  /** Captures the offset preceding any submission of this command. */
  ledgerEnd(): Promise<number>;
  /** Finds a committed issuance without submitting a command. Undefined means the covered history contains none. */
  recover(commandId: string, beginOffset: number, operator: string, trader: string, poolIds: readonly string[]): Promise<Issuance | undefined>;
  /** Issues the KYC receipt and approved pool grants atomically, retaining the same command ID on retry. */
  issue(commandId: string, beginOffset: number, operator: string, trader: string, poolIds: readonly string[],
    onHistoryChecked?: (throughOffset: number) => Promise<void>): Promise<Issuance>;
}

/** Reads the KYC receipt and the pool grants from an issuance transaction and rejects anything else it created. */
function parseIssuance(transaction: Transaction, templates: Packages, operator: string, trader: string, poolIds: readonly string[]): Issuance {
  const created = transaction.events.filter((event) => !('ExercisedEvent' in event)).map((event) => {
    if (!('CreatedEvent' in event)) throw new Error('Unexpected archive in issuance transaction');
    return event.CreatedEvent;
  });
  const receipts = created.filter(({ templateId }) => templateId === templates.attestation.id);
  const [receipt] = receipts;
  const receiptPayload = receipt && requireObject(receipt.createArgument);
  const approvedPoolIds = poolIds.toSorted();
  if (receipts.length !== 1 || !receipt || !receiptPayload || receiptPayload.venueOperator !== operator || receiptPayload.trader !== trader
    || !Array.isArray(receiptPayload.pools) || !isDeepStrictEqual(receiptPayload.pools.toSorted(), approvedPoolIds)
    || !isDeepStrictEqual(receipt.signatories, [operator]) || !isDeepStrictEqual(receipt.observers, [trader])) {
    // Grants committed without a matching receipt must never be submitted again.
    throw new HttpError(409, 'The committed transaction has no matching KYC receipt', 'ISSUANCE_RECEIPT_UNVERIFIED');
  }
  const grants = created.filter((event) => event !== receipt).map((event) => {
    const grant = requireObject(event.createArgument);
    const issuer = requireText(grant.dvv);
    if (event.templateId !== templates.access.id || grant.trader !== trader || !isDeepStrictEqual(event.signatories, [issuer])
      || !event.observers?.includes(trader)) throw new Error('Unexpected pool access in issuance transaction');
    return { issuer, poolId: requireText(grant.poolCid), contractId: event.contractId };
  });
  if (!isDeepStrictEqual(grants.map((grant) => grant.poolId).sort(), approvedPoolIds)) {
    throw new Error('Committed grants differ from the approved pools');
  }
  return { updateId: transaction.updateId, attestationId: receipt.contractId, grants };
}

function historyUnavailable(): HttpError {
  return new HttpError(503, 'The participant cannot verify the full issuance history', 'ISSUANCE_HISTORY_UNAVAILABLE');
}

/**
 * Searches the ledger from `beginOffset` for this command's issuance. The delegation exercise stays
 * visible to its controller after a handover; the DVV readers supply the grant projection.
 */
async function findIssuance(commandId: string, beginOffset: number, operator: string, trader: string, poolIds: readonly string[], templates: Packages) {
  const end = await operatorLedger.ledgerEnd();
  if (!Number.isSafeInteger(beginOffset) || beginOffset < 0 || beginOffset > end) throw historyUnavailable();
  if (beginOffset === end) return { end };
  const [{ participantPrunedUpToInclusive: prunedOffset = 0 }, readers] = await Promise.all([
    operatorLedger.api.get('/v2/state/latest-pruned-offsets'),
    (await operatorLedger.sdk()).party.list(),
  ]);
  if (!Number.isSafeInteger(prunedOffset) || prunedOffset < 0) throw historyUnavailable();
  const cumulative = [templates.attestation, templates.delegation, templates.access].map((template) => ({
    identifierFilter: { TemplateFilter: { value: { templateId: template.query } } },
  }));
  const filtersByParty = Object.fromEntries([operator, ...readers].map((party) => [party, { cumulative }]));
  let cursor = Math.max(beginOffset, prunedOffset);
  while (cursor < end) {
    const page = await operatorLedger.api.post('/v2/updates/get-updates-page', { body: {
      beginOffsetExclusive: cursor, endOffsetInclusive: end, maxPageSize: 100,
      updateFormat: { includeTransactions: {
        eventFormat: { filtersByParty, verbose: true }, transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
      } },
    } });
    const pageEnd = page.highestPageOffsetInclusive;
    if (page.lowestPageOffsetExclusive !== cursor || !Number.isSafeInteger(pageEnd) || pageEnd <= cursor || pageEnd > end
      || (!page.nextPageToken && pageEnd !== end)) throw historyUnavailable();
    for (const { update } of page.updates ?? []) {
      if (!update || !('Transaction' in update) || update.Transaction.value.commandId !== commandId) continue;
      const transaction = update.Transaction.value;
      const issuance = parseIssuance(transaction, templates, operator, trader, poolIds);
      const grantedContractIds = transaction.events.flatMap((event) => 'ExercisedEvent' in event ? [event.ExercisedEvent] : []).map((exercised) => {
        if (exercised.templateId !== templates.delegation.id || exercised.choice !== GRANT_CHOICE
          || !isDeepStrictEqual(exercised.actingParties, [operator]) || requireObject(exercised.choiceArgument).trader !== trader) {
          throw new Error('Unexpected delegation exercise in issuance history');
        }
        return requireText(exercised.exerciseResult);
      });
      if (!isDeepStrictEqual(grantedContractIds.sort(), issuance.grants.map((grant) => grant.contractId).sort())) {
        throw new Error('Grant contracts differ from the delegation exercise results');
      }
      return { end, issuance };
    }
    cursor = pageEnd;
  }
  // A surviving update proves success. Missing events in a pruned range cannot prove non-execution.
  if (prunedOffset > beginOffset) throw historyUnavailable();
  return { end };
}

export const onboardingLedger: OnboardingLedger = {
  ledgerEnd: () => operatorLedger.ledgerEnd(),
  async recover(commandId, beginOffset, operator, trader, poolIds) {
    return (await findIssuance(commandId, beginOffset, operator, trader, poolIds, await packages())).issuance;
  },
  async issue(commandId, beginOffset, operator, trader, poolIds, onHistoryChecked) {
    if (poolIds.length === 0 || new Set(poolIds).size !== poolIds.length) throw new Error('Expected distinct approved pools');
    const templates = await packages();
    const findCommitted = () => findIssuance(commandId, beginOffset, operator, trader, poolIds, templates);
    const history = await findCommitted();
    if (history.issuance) return history.issuance;
    const approvedPools = (await delegatedPools(operator))?.filter((pool) => poolIds.includes(pool.poolId)) ?? [];
    if (new Set(approvedPools.map((pool) => pool.poolId)).size !== approvedPools.length) {
      throw new HttpError(503, 'The participant has multiple active authorities for an approved pool');
    }
    if (approvedPools.length !== poolIds.length) {
      // The old delegation can have committed the grant immediately before the handover archived it.
      const { issuance } = await findCommitted();
      if (issuance) return issuance;
      throw new HttpError(409, 'The venue operator must review the selected pools again', 'REVIEW_AUTHORITY_CHANGED');
    }
    if (await operatorLedger.primaryParty() !== operator) throw new HttpError(503, 'The reviewing operator is unavailable');
    const commands = [
      create(templates.attestation, { venueOperator: operator, trader, pools: poolIds }),
      ...approvedPools.map((pool) => exercise(templates.delegation, pool.delegationCid, GRANT_CHOICE, { configCid: pool.configCid, trader })),
    ];
    const dvvs = [...new Set(approvedPools.map((pool) => pool.dvv))];
    // No matching command committed through this offset. Canton deduplicates anything still in flight after it.
    if (history.end > beginOffset) await onHistoryChecked?.(history.end);
    const transaction = await operatorLedger.submit([operator], dvvs, commands, { commandId, deduplicationOffset: history.end });
    if (transaction.commandId !== commandId) throw new Error('Unexpected command in issuance response');
    const issuance = parseIssuance(transaction, templates, operator, trader, poolIds);
    if (!issuance.grants.every((grant) => approvedPools.some((pool) => pool.poolId === grant.poolId && pool.dvv === grant.issuer))) {
      throw new Error('The pool grant was signed by a different DVV');
    }
    return issuance;
  },
};
