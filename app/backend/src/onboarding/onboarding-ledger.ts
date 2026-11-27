import { isDeepStrictEqual } from 'node:util';
import { v30_topology as v30 } from '@canton-network/core-ledger-proto';
import { pingArguments } from '@canton-dex/shared';
import { isHostActive } from '@canton-dex/shared/topology';
import { participantId } from '../canton/external-parties.js';
import { findPing, pingPackageId, pingTemplateId } from '../canton/ping.js';
import { effectiveParty } from './party-topology.js';
import { scanHistory } from '../canton/history.js';
import {
  exercise,
  packageRegistered,
  readableParties,
  requireObject,
  requireText,
  serviceUserRights,
  type Transaction,
} from '../canton/ledger.js';
import { HttpError } from '../platform/errors.js';
import type { StoredPartyChallenge } from '../platform/database.js';
import { packages, type Packages } from '../venue/packages.js';
import { delegatedPools, operatorLedger, reviewTransferred, venueSynchronizer } from '../venue/pools.js';

const GRANT_CHOICE = 'VenueDelegation_GrantPoolAccess';

/** The pool grants created by one issuance transaction. Each grant is signed by its pool's DVV. */
export interface Issuance {
  readonly updateId: string;
  readonly grants: { poolId: string; contractId: string; issuer: string }[];
}

export interface OnboardingLedger {
  readonly pingTemplateId: string;
  reviewTransferred(reviewer: string, successor: string, poolIds: readonly string[]): Promise<boolean>;
  pingContext(partyId: string): Promise<Pick<StoredPartyChallenge, 'operator' | 'synchronizerId' | 'beginOffset'>>;
  hasPing(challenge: StoredPartyChallenge): Promise<boolean>;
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

async function operatorReaders(operator: string, unavailable: HttpError) {
  const rights = await serviceUserRights(operatorLedger).catch(() => {
    throw unavailable;
  });
  const parties = readableParties(rights);
  if (parties !== 'any' && !parties.includes(operator)) throw unavailable;
  return parties;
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
  const history = await scanHistory(
    operatorLedger,
    beginOffset,
    () =>
      operatorReaders(
        operator,
        new HttpError(
          503,
          'The service cannot read the reviewing operator’s ledger history',
          'ISSUANCE_HISTORY_UNAVAILABLE',
        ),
      ),
    [templates.delegation.query, templates.access.query],
    (tx) => (tx.commandId === commandId ? tx : undefined),
  );
  if (history === 'incomplete') {
    throw new HttpError(503, 'The participant cannot verify the full issuance history', 'ISSUANCE_HISTORY_UNAVAILABLE');
  }
  const { end, result: transaction } = history;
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

async function requirePingPackage() {
  if (!(await packageRegistered(operatorLedger.api, pingPackageId))) {
    throw new HttpError(
      503,
      `The venue participant is missing the trusted Ping package ${pingPackageId}. Contact the venue operator.`,
      'PARTY_PROOF_PACKAGE_UNAVAILABLE',
    );
  }
}

export const onboardingLedger: OnboardingLedger = {
  pingTemplateId,
  reviewTransferred,
  async pingContext(partyId) {
    const operator = await operatorLedger.primaryParty();
    const [synchronizerId, venue] = await Promise.all([venueSynchronizer(operator), participantId(operatorLedger.api)]);
    const mapping = await effectiveParty(partyId, synchronizerId);
    const { CONFIRMATION, SUBMISSION } = v30.Enums_ParticipantPermission;
    if (
      !mapping?.participants.some(
        (host) =>
          host.participantUid === venue &&
          isHostActive(host) &&
          (host.permission === CONFIRMATION || host.permission === SUBMISSION),
      )
    ) {
      throw new HttpError(
        409,
        'The venue participant cannot confirm transactions for this Party ID. Check the ID or choose another party.',
        'PARTY_NOT_LOCAL',
      );
    }
    const [beginOffset] = await Promise.all([operatorLedger.ledgerEnd(), requirePingPackage()]);
    return { operator, synchronizerId, beginOffset };
  },
  async hasPing(challenge) {
    const unavailable = new HttpError(503, 'The service cannot read the operator’s Ping history');
    const result = await findPing(operatorLedger, {
      ...pingArguments(challenge.partyId, challenge.operator, challenge.nonce),
      synchronizerId: challenge.synchronizerId,
      afterOffset: challenge.beginOffset,
      recordedThrough: challenge.expiresAt,
    }).catch(() => {
      throw unavailable;
    });
    if (result === true) return true;
    await operatorReaders(challenge.operator, unavailable);
    if (result === 'incomplete')
      throw new HttpError(
        503,
        'The participant cannot verify the party proof history',
        'PARTY_PROOF_HISTORY_UNAVAILABLE',
      );
    // The participant may have been replaced since issuing the challenge.
    await requirePingPackage();
    return false;
  },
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
