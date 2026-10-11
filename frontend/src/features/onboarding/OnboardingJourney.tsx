import { WizardStepper, type WizardStepDef } from '@openzeppelin/ui-components';
import type { Onboarding } from '../../lib/api/types';
import './onboarding-journey.css';

export function OnboardingJourney({ onboarding }: { onboarding: Onboarding | null }) {
  const approved = onboarding?.review?.decision === 'APPROVED';
  const rejected = onboarding?.review?.decision === 'REJECTED';
  const partyReady = onboarding?.party?.confirmed === true;
  const complete = onboarding?.status === 'COMPLETED';
  const conflict = onboarding?.status === 'PARTY_CONFLICT';
  const confirmingParty = onboarding?.status === 'PARTY_UNRESOLVED';
  const confirmingAccess = onboarding?.status === 'LEDGER_UNRESOLVED';
  const heldByParticipant = onboarding?.partyMode === 'participant-test';
  const current = !onboarding ? 0 : !approved ? 1 : !partyReady ? 2 : 3;
  // Rejection and conflict stop the journey; unresolved commands still need confirmation.
  const currentStepIndex = rejected || conflict ? -1 : complete ? 4 : current;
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
      title: partyReady
        ? 'Party ready'
        : conflict
          ? 'Registration stopped'
          : confirmingParty
            ? 'Confirming party'
            : onboarding?.status === 'PARTY_SUBMITTING'
              ? 'Registering party'
              : heldByParticipant
                ? 'Party registration'
                : 'Register party',
      status: partyReady ? 'completed' : 'pending',
      isInvalid: conflict,
    },
    {
      id: 'access',
      title: complete ? 'Access confirmed' : confirmingAccess ? 'Confirming access' : 'Confirm access',
      status: complete ? 'completed' : 'pending',
    },
  ];

  return (
    <div
      className="onboarding-journey"
      role="group"
      aria-label="Onboarding progress"
      data-confirming={confirmingParty || confirmingAccess || undefined}
      data-stopped={rejected || conflict || undefined}
      data-approved={approved || undefined}
    >
      {complete ? null : (
        <p className="onboarding-journey-description">
          {heldByParticipant
            ? 'Your party is held by the venue participant.'
            : 'Add your details and send your application to the venue. Once approved, register your party with your wallet. The venue then confirms your pool access.'}
        </p>
      )}
      {/* The kit renders navigation buttons; this journey is an informational list. */}
      <div aria-hidden="true">
        <WizardStepper
          className="onboarding-journey-steps"
          steps={steps}
          currentStepIndex={currentStepIndex}
          furthestStepIndex={complete ? 4 : current}
          variant="horizontal"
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
