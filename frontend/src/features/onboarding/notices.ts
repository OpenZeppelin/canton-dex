import type { Onboarding } from '../../lib/api/types';
import type { EventNotice } from '../../app/notifications';
import { confirmedAttestation } from './progress';

// The observer keeps the first successful read as its baseline. A null previous
// record here means an application arrived after a successful empty read.
export function noticesBetween(previous: Onboarding | null, current: Onboarding | null): EventNotice[] {
  if (!current || (previous !== null && previous.id !== current.id)) return [];
  // Notices persist as onboarding advances; next actions belong in the current-step card.
  const notices: EventNotice[] = [];

  if (!previous) {
    notices.push({
      kind: `${current.id}:application`,
      title: 'Application submitted',
      detail: current.review ? undefined : 'Waiting for the operator review.',
    });
  }

  if (previous?.review == null && current.review !== null) {
    notices.push(
      current.review.decision === 'APPROVED'
        ? {
            kind: `${current.id}:approved`,
            title: 'Application approved',
            tone: 'success',
          }
        : {
            kind: `${current.id}:rejected`,
            title: 'Application rejected',
            detail: 'No pool access was granted.',
            tone: 'warning',
          },
    );
  }

  if (previous?.party?.confirmed !== true && current.party?.confirmed === true) {
    notices.push({
      kind: `${current.id}:party`,
      title: 'Party registered',
      tone: 'success',
      contract: { label: 'Party ID', value: current.party.partyId },
    });
  }

  // A step can confirm before its contract identifier arrives, so the baseline
  // is the identifier itself. Otherwise the notice would be lost in between.
  const attestation = confirmedAttestation(current);
  if (!confirmedAttestation(previous)?.contractId && attestation?.contractId) {
    notices.push({
      kind: `${current.id}:attestation`,
      title: 'KYC attestation confirmed',
      tone: 'success',
      contract: { label: 'Attestation contract', value: attestation.contractId },
    });
  }

  // Attestation and access may become unresolved in succession while the
  // aggregate onboarding status stays LEDGER_UNRESOLVED.
  const previousSteps = new Map(previous?.ledgerSteps.map((step) => [step.key, step.status]));
  for (const step of current.ledgerSteps) {
    if (step.status !== 'UNRESOLVED' || previousSteps.get(step.key) === 'UNRESOLVED') continue;
    notices.push({
      kind: `${current.id}:ledger:${step.key}:UNRESOLVED`,
      title: 'Onboarding ledger outcome unknown',
      detail: 'The venue is checking the ledger. Confirmation is still pending.',
      tone: 'warning',
    });
  }

  if (previous?.status === current.status) return notices;
  if (current.status === 'PARTY_UNRESOLVED') {
    notices.push({
      kind: `${current.id}:PARTY_UNRESOLVED`,
      title: 'Party registration unconfirmed',
      detail: 'The venue is checking the registration. Confirmation is still pending.',
      tone: 'warning',
    });
  }
  if (current.status === 'PARTY_CONFLICT') {
    notices.push({
      kind: `${current.id}:PARTY_CONFLICT`,
      title: 'Party registration needs attention',
      detail: 'Review the registration before continuing.',
      tone: 'error',
    });
  }
  if (current.status === 'COMPLETED') {
    notices.push({
      kind: `${current.id}:COMPLETED`,
      title: 'Onboarding completed',
      detail: 'Your approved pool access is confirmed.',
      tone: 'success',
    });
  }

  return notices;
}

export function onboardingQueueNoticesBetween(previous: readonly Onboarding[], current: readonly Onboarding[]): EventNotice[] {
  const before = new Map(previous.map((item) => [item.id, item]));
  return current.flatMap((item): EventNotice[] => {
    const was = before.get(item.id);
    if (!was && !item.review) return [{
      kind: `${item.id}:application`,
      title: 'New onboarding application',
      detail: item.application.legalName,
    }];
    if (was?.review || !item.review) return [];
    return [{
      kind: `${item.id}:review:${item.review.decision}`,
      title: item.review.decision === 'APPROVED' ? 'Application approved' : 'Application rejected',
      detail: item.application.legalName,
      tone: item.review.decision === 'APPROVED' ? 'success' : 'warning',
    }];
  });
}
