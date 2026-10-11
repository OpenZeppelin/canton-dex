import type { Onboarding } from '../../lib/api/types';

/** Where the action on the dashboard sends the trader. */
export type NextStepTarget = 'onboarding' | 'swap' | 'pools';

export interface NextStep {
  headline: string;
  /** A fact worth knowing before acting. Null where there is none. */
  detail: string | null;
  /** True only when the step is the trader's main business, not a wait. */
  primary: boolean;
  action: { label: string; target: NextStepTarget } | null;
}

/**
 * The one thing the trader can do next, read from the onboarding the venue
 * reports. Nothing here is derived from a balance or a settlement. A completed
 * onboarding has no next step here: the notification center announces it.
 */
export function nextStep(onboarding: Onboarding | null): NextStep | null {
  if (!onboarding) {
    return {
      headline: 'Start your onboarding',
      detail: null,
      // Applying is the trader's own act, like registering a party. Only a
      // wait on someone else is offered quietly.
      primary: true,
      action: { label: 'Start onboarding', target: 'onboarding' },
    };
  }

  switch (onboarding.status) {
    case 'REJECTED':
      return {
        headline: 'Your application was rejected',
        detail: null,
        primary: false,
        action: { label: 'View onboarding', target: 'onboarding' },
      };

    case 'AWAITING_REVIEW_AND_PARTY':
    case 'AWAITING_REVIEW':
      return {
        headline: 'Waiting for the venue operator',
        detail: null,
        primary: false,
        action: { label: 'View onboarding', target: 'onboarding' },
      };

    case 'AWAITING_PARTY':
      return {
        headline:
          onboarding.partyMode === 'participant-test' ? 'Party held by the venue participant' : 'Register your party',
        detail: null,
        primary: onboarding.partyMode === 'external',
        action: {
          label: onboarding.partyMode === 'participant-test' ? 'View onboarding' : 'Register party',
          target: 'onboarding',
        },
      };

    case 'PARTY_SUBMITTING':
      return {
        headline: 'Registering your party',
        detail: null,
        primary: false,
        action: { label: 'View progress', target: 'onboarding' },
      };

    case 'PARTY_UNRESOLVED':
      return {
        headline: 'Confirming your party registration',
        detail: null,
        primary: false,
        action: { label: 'View progress', target: 'onboarding' },
      };

    case 'PARTY_CONFLICT':
      return {
        headline: 'Party registration stopped',
        detail: 'This party already exists',
        primary: false,
        action: { label: 'View onboarding', target: 'onboarding' },
      };

    case 'LEDGER_PENDING':
    case 'LEDGER_SUBMITTING':
      return {
        headline: 'Finishing on the ledger',
        detail: null,
        primary: false,
        action: { label: 'View progress', target: 'onboarding' },
      };

    case 'LEDGER_UNRESOLVED':
      return {
        headline: 'Confirming a ledger command',
        detail: null,
        primary: false,
        action: { label: 'View progress', target: 'onboarding' },
      };

    case 'COMPLETED':
      return null;
  }
}
