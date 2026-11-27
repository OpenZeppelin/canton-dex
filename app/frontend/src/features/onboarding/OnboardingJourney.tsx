import type { Onboarding, OnboardingStatus } from '@canton-dex/client';
import { WizardStepper, type WizardStepDef } from '@openzeppelin/ui-components';
import './onboarding-journey.css';

/** What the trader sees in each status. Every status is listed, so a new one cannot be forgotten. */
interface StatusView {
  message?: string;
  /** The trader can create or link a party. */
  registersParty?: true;
  updatesPaused?: true;
  partyStep?: string;
  accessStep?: string;
}

export const statusViews: Record<OnboardingStatus, StatusView> = {
  AWAITING_REVIEW_AND_PARTY: {},
  AWAITING_REVIEW: {},
  REJECTED: { updatesPaused: true },
  AWAITING_PARTY: { registersParty: true },
  PARTY_SUBMITTING: {
    message: 'Waiting for the participant to confirm your signed registration.',
    partyStep: 'Registering party',
  },
  PARTY_REJECTED: {
    message: 'The participant rejected the registration. Prepare a new request with your wallet.',
    registersParty: true,
    partyStep: 'Prepare registration again',
  },
  PARTY_CONFLICT: { updatesPaused: true, registersParty: true, partyStep: 'Choose another party' },
  PARTY_UNRESOLVED: {
    message: 'Your signature is saved. You can check for confirmation or retry the same signed registration.',
    partyStep: 'Confirming party',
  },
  LEDGER_PENDING: { message: 'Your party is verified. Pool access is pending.' },
  LEDGER_SUBMITTING: { message: 'Waiting for Canton to confirm your pool access.' },
  LEDGER_UNRESOLVED: {
    message: 'Canton has not confirmed your pool access yet.',
    accessStep: 'Confirming access',
  },
  COMPLETED: { updatesPaused: true, accessStep: 'Access confirmed' },
};

export function OnboardingJourney({ onboarding }: { onboarding: Onboarding | null }) {
  const status = onboarding?.status;
  const view = status ? statusViews[status] : {};
  const approved = onboarding?.review?.decision === 'APPROVED';
  const rejected = onboarding?.review?.decision === 'REJECTED';
  const partyReady = !!onboarding?.verifiedPartyId;
  const complete = status === 'COMPLETED';
  const furthestStepIndex = complete ? 4 : !onboarding ? 0 : !approved ? 1 : !partyReady ? 2 : 3;
  const currentStepIndex = rejected ? -1 : furthestStepIndex;
  const steps: WizardStepDef[] = [
    {
      id: 'details',
      title: onboarding ? 'Details sent' : 'Your details',
      status: onboarding ? 'completed' : 'pending',
    },
    {
      id: 'review',
      title: rejected ? 'Application rejected' : approved ? 'Venue approved' : 'Venue review',
      status: approved ? 'completed' : 'pending',
      isInvalid: rejected,
    },
    {
      id: 'party',
      title: partyReady ? 'Party verified' : (view.partyStep ?? 'Choose a party'),
      status: partyReady ? 'completed' : 'pending',
    },
    {
      id: 'access',
      title: view.accessStep ?? 'Confirm access',
      status: complete ? 'completed' : 'pending',
    },
  ];

  return (
    <div
      className="onboarding-journey"
      role="group"
      aria-label="Onboarding progress"
      data-confirming={status === 'PARTY_UNRESOLVED' || status === 'LEDGER_UNRESOLVED' || undefined}
      data-stopped={rejected || undefined}
      data-approved={approved || undefined}
    >
      {/* The kit renders navigation buttons; this journey is an informational list. */}
      <div aria-hidden="true">
        <WizardStepper
          className="onboarding-journey-steps"
          steps={steps}
          currentStepIndex={currentStepIndex}
          furthestStepIndex={furthestStepIndex}
        />
      </div>
      <ol className="sr-only" aria-label="Onboarding steps">
        {steps.map((step, index) => (
          <li key={step.id} aria-current={index === currentStepIndex ? 'step' : undefined}>
            {step.title}:{' '}
            {step.isInvalid
              ? 'stopped'
              : step.status === 'completed'
                ? 'complete'
                : index === currentStepIndex
                  ? 'current'
                  : 'pending'}
          </li>
        ))}
      </ol>
    </div>
  );
}
