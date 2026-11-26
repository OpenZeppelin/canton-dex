import type { Onboarding, OnboardingStatus } from '@canton-dex/client';
import { WizardStepper, type WizardStepDef } from '@openzeppelin/ui-components';
import './onboarding-journey.css';

const partyTitles: Partial<Record<OnboardingStatus, string>> = {
  PARTY_CONFLICT: 'Registration stopped',
  PARTY_UNRESOLVED: 'Confirming party',
  PARTY_SUBMITTING: 'Registering party',
  PARTY_REJECTED: 'Prepare registration again',
};

export function OnboardingJourney({ onboarding }: { onboarding: Onboarding | null }) {
  const status = onboarding?.status;
  const approved = onboarding?.review?.decision === 'APPROVED';
  const rejected = onboarding?.review?.decision === 'REJECTED';
  const partyReady = onboarding?.party?.status === 'CONFIRMED';
  const complete = status === 'COMPLETED';
  const conflict = status === 'PARTY_CONFLICT';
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
      title: partyReady ? 'Party ready' : ((status && partyTitles[status]) ?? 'Register party'),
      status: partyReady ? 'completed' : 'pending',
      isInvalid: conflict,
    },
    {
      id: 'access',
      title: complete ? 'Access confirmed' : status === 'LEDGER_UNRESOLVED' ? 'Confirming access' : 'Confirm access',
      status: complete ? 'completed' : 'pending',
    },
  ];

  return (
    <div
      className="onboarding-journey"
      role="group"
      aria-label="Onboarding progress"
      data-confirming={status === 'PARTY_UNRESOLVED' || status === 'LEDGER_UNRESOLVED' || undefined}
      data-stopped={rejected || conflict || undefined}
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
