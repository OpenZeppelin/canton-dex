import type { PoolProposalRecord } from '../../lib/api/types';
import type { EventNotice } from '../../app/notifications';

function failedDecision(proposal: PoolProposalRecord): EventNotice {
  return {
    kind: `${proposal.proposalId}:DECISION_FAILED:${proposal.updatedAt}`,
    title: `${proposal.name} ${proposal.status === 'CREATED' ? 'acceptance needs attention' : 'decision failed'}`,
    detail: proposal.error ?? 'The venue could not complete this decision.',
    tone: 'error',
  };
}

function outcome(proposal: PoolProposalRecord): EventNotice | null {
  switch (proposal.status) {
    case 'CREATED':
      if (proposal.decisionPending) return null;
      if (proposal.error !== null) return failedDecision(proposal);
      return {
        kind: `${proposal.proposalId}:CREATED`,
        title: `${proposal.name} created`,
        tone: 'success',
        ...(proposal.poolId ? { contract: { label: 'Pool contract', value: proposal.poolId } } : {}),
      };
    case 'REJECTED':
      return {
        kind: `${proposal.proposalId}:REJECTED`,
        title: `${proposal.name} rejected`,
        detail: proposal.error ?? 'The DVV rejected this proposal.',
        tone: 'warning',
      };
    case 'FAILED':
      return {
        kind: `${proposal.proposalId}:FAILED`,
        title: `${proposal.name} failed`,
        detail: proposal.error ?? 'The ledger refused this proposal.',
        tone: 'error',
      };
    default:
      return null;
  }
}

/**
 * The observer establishes its baseline before calling this comparator.
 * A proposal first seen here may have completed between two polls.
 */
export function poolNoticesBetween(
  previous: readonly PoolProposalRecord[],
  current: readonly PoolProposalRecord[],
  authority = false,
): EventNotice[] {
  const before = new Map(previous.map((proposal) => [proposal.proposalId, proposal]));
  const notices: EventNotice[] = [];
  // The API lists newest first; publish receives each proposal's changes oldest first.
  for (const proposal of [...current].reverse()) {
    const was = before.get(proposal.proposalId);
    if (was?.decisionPending && !proposal.decisionPending && proposal.error !== null) {
      notices.push(failedDecision(proposal));
    } else {
      const acceptanceCompleted =
        proposal.status === 'CREATED' &&
        proposal.error === null &&
        !proposal.decisionPending &&
        (was?.error != null || was?.decisionPending);
      if (was?.status !== proposal.status || acceptanceCompleted) {
        const notice = outcome(proposal);
        if (notice) notices.push(notice);
      }
    }

    const becamePending =
      proposal.status === 'PENDING' && was?.status !== 'PENDING' && !was?.decisionPending && !proposal.decisionPending;
    const proposalConfirmed = becamePending && (!was || was.proposalCid === null);
    if (authority && proposalConfirmed)
      notices.push({
        kind: `${proposal.proposalId}:NEW`,
        title: 'New pool proposal',
        detail: proposal.name,
      });
    if (!authority && proposalConfirmed && proposal.error === null)
      notices.push({
        kind: `${proposal.proposalId}:PENDING`,
        title: `${proposal.name} proposal confirmed`,
        detail: 'Waiting for the DVV decision.',
        tone: 'success',
      });
    if (becamePending && was?.proposalCid != null && proposal.error !== null)
      notices.push({
        kind: `${proposal.proposalId}:WITHDRAWAL_FAILED:${proposal.updatedAt}`,
        title: `${proposal.name} withdrawal needs attention`,
        detail: proposal.error,
        tone: 'error',
      });
    let operation = 'proposal';
    if (proposal.decisionPending) operation = 'decision';
    else if (proposal.proposalCid !== null) operation = 'withdrawal';
    if (was?.status !== proposal.status && proposal.status === 'SUBMITTING' && !proposal.decisionPending)
      notices.push({
        kind: `${proposal.proposalId}:${operation}:SUBMITTING:${proposal.updatedAt}`,
        title: `${proposal.name} ${operation} sent`,
        detail: 'Waiting for ledger confirmation.',
      });
    if (!was?.decisionPending && proposal.decisionPending)
      notices.push({
        kind: `${proposal.proposalId}:DECISION_PENDING:${proposal.updatedAt}`,
        title: `${proposal.name} decision pending`,
        detail: 'Waiting for ledger confirmation and settlement permission.',
      });
    if (was?.status !== proposal.status && proposal.status === 'UNRESOLVED')
      notices.push({
        kind: `${proposal.proposalId}:${operation}:UNRESOLVED:${proposal.updatedAt}`,
        title: `${proposal.name} ${operation} outcome unknown`,
        detail: 'The venue is checking the ledger. Confirmation is still pending.',
        tone: 'warning',
      });
    if (was?.status !== proposal.status && proposal.status === 'WITHDRAWN')
      notices.push({
        kind: `${proposal.proposalId}:WITHDRAWN`,
        title: `${proposal.name} proposal withdrawn`,
        tone: 'success',
      });
  }
  return notices;
}
