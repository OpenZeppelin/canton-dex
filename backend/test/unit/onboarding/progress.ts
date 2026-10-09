import type { PartyPreparation } from '../../../src/onboarding/model.js';
import type { ExternalParties, OnboardingLedger, OnboardingProgress } from '../../../src/onboarding/ports.js';

function unexpected(method: string): () => never {
  return () => {
    throw new Error(`Unexpected ${method}`);
  };
}

/**
 * Fails on onboarding progress operations unless a test overrides them.
 * `initializeLedgerSteps` does nothing.
 */
export class ProgressDouble implements OnboardingProgress {
  review: OnboardingProgress['review'] = unexpected('review');
  get: OnboardingProgress['get'] = unexpected('get');
  getOwned: OnboardingProgress['getOwned'] = unexpected('getOwned');
  mine: OnboardingProgress['mine'] = unexpected('mine');
  claimParty: OnboardingProgress['claimParty'] = unexpected('claimParty');
  confirmParty: OnboardingProgress['confirmParty'] = unexpected('confirmParty');
  unresolvedParty: OnboardingProgress['unresolvedParty'] = unexpected('unresolvedParty');
  deniedParty: OnboardingProgress['deniedParty'] = unexpected('deniedParty');
  conflictedParty: OnboardingProgress['conflictedParty'] = unexpected('conflictedParty');
  pending: OnboardingProgress['pending'] = unexpected('pending');
  initializeLedgerSteps(_id: string): Promise<void> {
    return Promise.resolve();
  }
  claim: OnboardingProgress['claim'] = unexpected('claim');
  beginOffset: OnboardingProgress['beginOffset'] = unexpected('beginOffset');
  confirmed: OnboardingProgress['confirmed'] = unexpected('confirmed');
  unresolved: OnboardingProgress['unresolved'] = unexpected('unresolved');
}

/** Fails on external-party operations unless a test overrides them. */
export class PartiesDouble implements ExternalParties {
  enableUser: ExternalParties['enableUser'] = unexpected('user provisioning');
  prepare: ExternalParties['prepare'] = unexpected('party preparation');
  allocate: ExternalParties['allocate'] = unexpected('party allocation');
  confirmed: ExternalParties['confirmed'] = unexpected('party lookup');
}

/** Fails on ledger operations unless a test overrides them. */
export class LedgerDouble implements OnboardingLedger {
  readonly packageId = 'package';
  ledgerEnd: OnboardingLedger['ledgerEnd'] = unexpected('ledger end');
  attest: OnboardingLedger['attest'] = unexpected('attestation');
  grantAccess: OnboardingLedger['grantAccess'] = unexpected('pool access');
  recover: OnboardingLedger['recover'] = unexpected('recovery');
}

export const SILENT_LOG = { warn: () => undefined };

export const APPLICATION = { legalName: 'David', countryCode: 'AR', documentReferences: ['reference'], documents: [] };

export function party(status: PartyPreparation['status'], overrides: Partial<PartyPreparation> = {}): PartyPreparation {
  return {
    preparationId: 'preparation',
    partyId: 'david::key',
    confirmed: status === 'CONFIRMED',
    publicKey: 'key',
    publicKeyFingerprint: 'fingerprint',
    multiHash: 'hash',
    synchronizerId: 'synchronizer',
    status,
    participantId: 'participant',
    topologyTransactions: ['original-topology'],
    ...overrides,
  };
}
