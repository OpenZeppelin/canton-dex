import type { DexClient, Onboarding, OnboardingStatus, PartyStatus, Review } from '@canton-dex/client';
import type { WalletConnection } from '@canton-dex/client/wallets';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect } from 'vitest';
import { WalletConnectionProvider } from '../app/walletConnection';
import { TraderOnboarding } from '../features/onboarding/TraderOnboarding';

export { createClientForTest as clientForTest } from './client';

export const signer = { publicKey: 'public-key', fingerprint: 'wallet-fingerprint' };
export const hashHex = '1220' + 'ab'.repeat(32);
export const hashBase64 = btoa(String.fromCharCode(0x12, 0x20) + '\xab'.repeat(32));

export const applied: Onboarding = {
  id: 'application-1',
  accountId: 'trader-1',
  application: {
    legalName: 'Patagonia Markets',
    countryCode: 'AR',
    documents: [
      {
        id: 'document-1',
        category: 'IDENTITY',
        fileName: 'passport.pdf',
        mediaType: 'application/pdf',
        sizeBytes: 182_311,
        simulated: true,
      },
    ],
  },
  status: 'AWAITING_REVIEW_AND_PARTY',
  createdAt: '2026-11-24T12:00:00Z',
  review: null,
  party: null,
  pendingPartyChallenge: null,
  verifiedPartyId: null,
  ledgerSteps: [],
  suggestedPartyHint: 'dex_patagonia_markets',
};

const approval: Review = {
  decision: 'APPROVED',
  approvedPoolIds: ['p1', 'p2'],
  partyHint: 'dex_patagonia',
  reviewedAt: applied.createdAt,
  reviewedBy: 'operator',
};
const rejection: Review = { ...approval, decision: 'REJECTED', approvedPoolIds: [], partyHint: null };

export function createParty(status: PartyStatus, expiresInMs = 600_000): NonNullable<Onboarding['party']> {
  return {
    preparationId: 'prep',
    partyId: `dex_patagonia::${signer.fingerprint}`,
    publicKey: signer.publicKey,
    publicKeyFingerprint: signer.fingerprint,
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    multiHash: hashBase64,
    participantId: 'venue-node',
    status,
    topologyTransactions: ['topology'],
  };
}

/** One onboarding in each status, with the review and party state the backend would report for it. */
export function createOnboardingIn(status: OnboardingStatus): Onboarding {
  const shapes: Record<OnboardingStatus, Partial<Onboarding>> = {
    AWAITING_REVIEW_AND_PARTY: {},
    AWAITING_REVIEW: { party: createParty('CONFIRMED') },
    REJECTED: { review: rejection },
    AWAITING_PARTY: { review: approval },
    PARTY_SUBMITTING: { review: approval, party: createParty('SUBMITTING') },
    PARTY_REJECTED: { review: approval, party: createParty('REJECTED') },
    PARTY_CONFLICT: { review: approval, party: createParty('CONFLICT') },
    PARTY_UNRESOLVED: { review: approval, party: createParty('UNRESOLVED') },
    LEDGER_PENDING: { review: approval, party: createParty('CONFIRMED') },
    LEDGER_SUBMITTING: { review: approval, party: createParty('CONFIRMED') },
    LEDGER_UNRESOLVED: { review: approval, party: createParty('CONFIRMED') },
    COMPLETED: { review: approval, party: createParty('CONFIRMED') },
  };
  const state = shapes[status];
  return {
    ...applied,
    ...state,
    status,
    verifiedPartyId: state.party?.status === 'CONFIRMED' ? state.party.partyId : null,
  };
}

export function renderTrader(client: DexClient, connection?: WalletConnection, reactStrictMode = false) {
  return render(
    <WalletConnectionProvider identity="trader" connection={connection}>
      <TraderOnboarding client={client} />
    </WalletConnectionProvider>,
    { reactStrictMode },
  );
}

export async function clickButton(name: string | RegExp) {
  fireEvent.click(await screen.findByRole('button', { name }));
}

/** Radix selects a tab on mouse down, not on click. */
export async function selectTab(name: string | RegExp) {
  fireEvent.mouseDown(await screen.findByRole('tab', { name }));
}

/** Opens the details of a request or claim from its reference, whose title is the full ID, and returns them. */
export async function openRequestDetails(reference: string) {
  fireEvent.click(await screen.findByTitle(reference));
  return within(await screen.findByRole('dialog'));
}

/** Closes the open details with Escape, which leaves the rest of the page to assistive technology again. */
export function closeRequestDetails() {
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
}
