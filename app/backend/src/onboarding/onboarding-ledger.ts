import { isDeepStrictEqual } from 'node:util';
import { findCommandTransaction } from '../canton/history.js';
import { exercise, requireObject, requireText, type Transaction } from '../canton/ledger.js';
import { HttpError } from '../platform/errors.js';
import { packages, type Packages } from '../venue/packages.js';
import { delegatedPools, operatorLedger } from '../venue/pools.js';

const GRANT_CHOICE = 'VenueDelegation_GrantPoolAccess';

/** The pool grants created by one issuance transaction. Each grant is signed by its pool's DVV. */
export interface Issuance {
  readonly updateId: string;
  readonly grants: { poolId: string; contractId: string; issuer: string }[];
}

export interface OnboardingLedger {
  /** Reads the current ledger end so onboarding can save it before the first submission. */
  ledgerEnd(): Promise<number>;
  /** Finds a committed issuance without submitting a command. Undefined means the covered history contains none. */
  recover(
    commandId: string,
    beginOffset: number,
    operator: string,
    trader: string,
    poolIds: readonly string[],
  ): Promise<Issuance | undefined>;
  /**
   * Recovers a committed issuance or submits all approved grants in one transaction with the same command ID.
   * Before submission, reports any newer offset through which the command was absent.
   */
  issue(
    commandId: string,
    beginOffset: number,
    operator: string,
    trader: string,
    poolIds: readonly string[],
    onHistoryChecked?: (throughOffset: number) => Promise<void>,
  ): Promise<Issuance>;
}

/** Reads the pool grants from an issuance transaction and rejects anything else it created. */
function parseIssuance(
  transaction: Transaction,
  templates: Packages,
  trader: string,
  poolIds: readonly string[],
): Issuance {
  const grants = transaction.events
    .filter((event) => !('ExercisedEvent' in event))
    .map((event) => {
      if (!('CreatedEvent' in event)) throw new Error('Unexpected archive in issuance transaction');
      const { templateId, contractId, createArgument, signatories, observers } = event.CreatedEvent;
      const grant = requireObject(createArgument);
      const issuer = requireText(grant.dvv);
      if (
        templateId !== templates.access.id ||
        grant.trader !== trader ||
        !isDeepStrictEqual(signatories, [issuer]) ||
        !observers?.includes(trader)
      )
        throw new Error('Unexpected pool access in issuance transaction');
      return { issuer, poolId: requireText(grant.poolCid), contractId };
    });
  if (!isDeepStrictEqual(grants.map((grant) => grant.poolId).sort(), poolIds.toSorted())) {
    throw new Error('Committed grants differ from the approved pools');
  }
  return { updateId: transaction.updateId, grants };
}

/**
 * Searches after `beginOffset` and checks the delegation exercises against the grants they created.
 * The operator can still see its exercise after a handover. The DVVs can see the grants.
 */
async function findIssuance(
  commandId: string,
  beginOffset: number,
  operator: string,
  trader: string,
  poolIds: readonly string[],
  templates: Packages,
) {
  const history = await findCommandTransaction(operatorLedger, commandId, beginOffset, operator, [
    templates.delegation,
    templates.access,
  ]);
  if (history === 'incomplete') {
    throw new HttpError(503, 'The participant cannot verify the full issuance history', 'ISSUANCE_HISTORY_UNAVAILABLE');
  }
  const { end, transaction } = history;
  if (!transaction) return { end };
  const issuance = parseIssuance(transaction, templates, trader, poolIds);
  const grantedContractIds = transaction.events
    .flatMap((event) => ('ExercisedEvent' in event ? [event.ExercisedEvent] : []))
    .map((exercised) => {
      if (
        exercised.templateId !== templates.delegation.id ||
        exercised.choice !== GRANT_CHOICE ||
        !isDeepStrictEqual(exercised.actingParties, [operator]) ||
        requireObject(exercised.choiceArgument).trader !== trader
      ) {
        throw new Error('Unexpected delegation exercise in issuance history');
      }
      return requireText(exercised.exerciseResult);
    });
  if (!isDeepStrictEqual(grantedContractIds.sort(), issuance.grants.map((grant) => grant.contractId).sort())) {
    throw new Error('Grant contracts differ from the delegation exercise results');
  }
  return { end, issuance };
}

export const onboardingLedger: OnboardingLedger = {
  ledgerEnd: () => operatorLedger.ledgerEnd(),
  async recover(commandId, beginOffset, operator, trader, poolIds) {
    return (await findIssuance(commandId, beginOffset, operator, trader, poolIds, await packages())).issuance;
  },
  async issue(commandId, beginOffset, operator, trader, poolIds, onHistoryChecked) {
    if (poolIds.length === 0 || new Set(poolIds).size !== poolIds.length)
      throw new Error('Expected distinct approved pools');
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
    if ((await operatorLedger.primaryParty()) !== operator)
      throw new HttpError(503, 'The reviewing operator is unavailable');
    const commands = approvedPools.map((pool) =>
      exercise(templates.delegation, pool.delegationCid, GRANT_CHOICE, { configCid: pool.configCid, trader }),
    );
    const dvvs = [...new Set(approvedPools.map((pool) => pool.dvv))];
    // No matching command committed through this offset. Canton deduplicates anything still in flight after it.
    if (history.end > beginOffset) await onHistoryChecked?.(history.end);
    const transaction = await operatorLedger.submit([operator], dvvs, commands, {
      commandId,
      deduplicationOffset: history.end,
    });
    if (transaction.commandId !== commandId) throw new Error('Unexpected command in issuance response');
    const issuance = parseIssuance(transaction, templates, trader, poolIds);
    if (
      !issuance.grants.every((grant) =>
        approvedPools.some((pool) => pool.poolId === grant.poolId && pool.dvv === grant.issuer),
      )
    ) {
      throw new Error('The pool grant was signed by a different DVV');
    }
    return issuance;
  },
};
