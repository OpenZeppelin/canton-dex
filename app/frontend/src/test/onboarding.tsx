import {
  createDexClient,
  type Onboarding,
  type OnboardingStatus,
  type PartyStatus,
  type Review,
} from '@canton-dex/client';
import type { WalletConnection } from '@canton-dex/client/wallets';
import { fireEvent, render, screen } from '@testing-library/react';
import { WalletConnectionProvider } from '../app/walletConnection';
import { TraderOnboarding } from '../features/onboarding/TraderOnboarding';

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
  pendingPartyId: null,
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

export function party(status: PartyStatus, expiresInMs = 600_000): NonNullable<Onboarding['party']> {
  return {
    preparationId: 'prep',
    partyId: `dex_patagonia::${signer.fingerprint}`,
    publicKey: signer.publicKey,
    publicKeyFingerprint: signer.fingerprint,
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    multiHash: hashBase64,
    synchronizerId: 'venue-network',
    participantId: 'venue-node',
    status,
    topologyTransactions: ['topology'],
  };
}

/** One onboarding in each status, with the review and party state the backend would report for it. */
export function onboardingIn(status: OnboardingStatus): Onboarding {
  const shapes: Record<OnboardingStatus, Partial<Onboarding>> = {
    AWAITING_REVIEW_AND_PARTY: {},
    AWAITING_REVIEW: { party: party('CONFIRMED') },
    REJECTED: { review: rejection },
    AWAITING_PARTY: { review: approval },
    PARTY_SUBMITTING: { review: approval, party: party('SUBMITTING') },
    PARTY_REJECTED: { review: approval, party: party('REJECTED') },
    PARTY_CONFLICT: { review: approval, party: party('CONFLICT') },
    PARTY_UNRESOLVED: { review: approval, party: party('UNRESOLVED') },
    LEDGER_PENDING: { review: approval, party: party('CONFIRMED') },
    LEDGER_SUBMITTING: { review: approval, party: party('CONFIRMED') },
    LEDGER_UNRESOLVED: { review: approval, party: party('CONFIRMED') },
    COMPLETED: { review: approval, party: party('CONFIRMED') },
  };
  const state = shapes[status];
  return {
    ...applied,
    ...state,
    status,
    verifiedPartyId: state.party?.status === 'CONFIRMED' ? state.party.partyId : null,
  };
}

export function clientForTest(fetchImpl: typeof fetch = globalThis.fetch) {
  return createDexClient({ baseUrl: '/api', getAccessToken: () => 'token', fetchImpl });
}

export function renderTrader(
  client: ReturnType<typeof clientForTest>,
  connection?: WalletConnection,
  reactStrictMode = false,
) {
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
