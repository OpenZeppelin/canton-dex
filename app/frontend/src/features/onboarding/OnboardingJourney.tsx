import type { Onboarding, OnboardingStatus, PartyRegistrationBlock } from '@canton-dex/client';
import { WizardStepper, type WizardStepDef } from '@openzeppelin/ui-components';
import './onboarding-journey.css';

/** What the trader sees in each status. Every status is listed, so a new one cannot be forgotten. */
interface StatusView {
  message?: string;
  block?: string;
  /** Resubmits the saved signature. Reads never send ledger commands, so nothing else resumes these statuses. */
  retryLabel?: string;
  /** The trader can prepare and sign a party. */
  registersParty?: true;
  /** No further read can change it. */
  final?: true;
  partyStep?: string;
  accessStep?: string;
}

const statusViews: Record<OnboardingStatus, StatusView> = {
  AWAITING_REVIEW_AND_PARTY: {},
  AWAITING_REVIEW: {},
  REJECTED: { final: true },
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
  PARTY_CONFLICT: { final: true, partyStep: 'Registration stopped' },
  PARTY_UNRESOLVED: {
    message: 'Your signature is saved. You can check for confirmation or retry the same signed registration.',
    retryLabel: 'Retry signed registration',
    partyStep: 'Confirming party',
  },
  LEDGER_PENDING: { message: 'Your party is registered. Pool access is pending.', retryLabel: 'Retry pool access' },
  LEDGER_SUBMITTING: { message: 'Waiting for Canton to confirm your pool access.' },
  LEDGER_UNRESOLVED: {
    message: 'Canton has not confirmed your pool access yet.',
    retryLabel: 'Retry pool access',
    accessStep: 'Confirming access',
  },
  COMPLETED: { final: true, accessStep: 'Access confirmed' },
};

const registrationBlocks: Record<PartyRegistrationBlock, string> = {
  PARTY_ALLOCATION_LIMIT:
    'Your account has reached its party allocation limit. Contact the venue operator before you try again.',
  PARTY_ALLOCATION_DENIED:
    'Canton declined the registration. Ask the venue operator to check your party allocation limit and registration permissions before you sign again.',
  PARTY_SESSION_EXPIRED:
    'Canton could not verify your session. Sign out and sign in again before you resume registration.',
};

export function onboardingView(onboarding: Onboarding | null | undefined): StatusView {
  if (!onboarding) return {};
  const reason = onboarding.party?.registrationBlock;
  if (onboarding.status === 'PARTY_REJECTED' && reason)
    return { block: registrationBlocks[reason], partyStep: 'Party registration blocked' };
  return statusViews[onboarding.status];
}

export function OnboardingJourney({ onboarding }: { onboarding: Onboarding | null }) {
  const status = onboarding?.status;
  const view = onboardingView(onboarding);
  const approved = onboarding?.review?.decision === 'APPROVED';
  const rejected = onboarding?.review?.decision === 'REJECTED';
  const partyReady = onboarding?.party?.status === 'CONFIRMED';
  const complete = status === 'COMPLETED';
  const conflict = status === 'PARTY_CONFLICT' || !!view.block;
  const furthestStepIndex = complete ? 4 : !onboarding ? 0 : !approved ? 1 : !partyReady ? 2 : 3;
  // Rejection and conflict stop the journey; unresolved commands still need confirmation.
  const currentStepIndex = rejected || conflict ? -1 : furthestStepIndex;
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
      title: partyReady ? 'Party ready' : (view.partyStep ?? 'Register party'),
      status: partyReady ? 'completed' : 'pending',
      isInvalid: conflict,
    },
    {
      id: 'access',
      title: view.accessStep ?? 'Confirm access',
      status: complete ? 'completed' : 'pending',
    },
  ];

  return (
    <div
      className="workspace-aside onboarding-journey"
      role="group"
      aria-label="Onboarding progress"
      data-confirming={status === 'PARTY_UNRESOLVED' || status === 'LEDGER_UNRESOLVED' || undefined}
      data-stopped={rejected || conflict || undefined}
      data-approved={approved || undefined}
    >
      <h2>Application progress</h2>
      {/* The kit renders navigation buttons; this journey is an informational list. */}
      <div aria-hidden="true">
        <WizardStepper
          variant="vertical"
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
