import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from '../App';
import { DexProvider } from '../app/runtime';
import { noticesBetween } from '../features/onboarding/notices';
import { keycloakSession, testClient } from './clients';
import { goTo } from './flows';
import type { LedgerStep, Onboarding, Profile } from '../lib/api/types';
import { FAUCET_AVAILABLE } from './venue-fixtures';

const DAVID: Profile = {
  accountId: 'david',
  displayName: 'David Whitfield',
  role: 'TRADER',
  partyId: null,
};
const CONTRACT_ID = '00a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071829';

function step(overrides: Partial<LedgerStep> & Pick<LedgerStep, 'key'>): LedgerStep {
  return {
    commandId: 'cmd',
    status: 'PENDING',
    contractId: null,
    updateId: null,
    issuer: null,
    ...overrides,
  };
}

function record(overrides: Partial<Onboarding> = {}): Onboarding {
  return {
    id: 'onb-0001',
    accountId: DAVID.accountId,
    application: {
      legalName: 'Whitfield Capital LLC',
      countryCode: 'US',
      documents: [],
      documentReferences: [],
    },
    status: 'AWAITING_REVIEW_AND_PARTY',
    partyMode: 'external',
    createdAt: '2026-09-18T08:00:00Z',
    review: null,
    party: null,
    ledgerSteps: [],
    suggestedPartyHint: 'whitfield',
    ...overrides,
  };
}

const APPROVED = record({
  status: 'AWAITING_PARTY',
  review: {
    decision: 'APPROVED',
    approvedPoolIds: ['pool-usdc-eurc'],
    reviewedBy: 'operator',
    reviewedAt: '2026-09-18T09:00:00Z',
    partyHint: 'whitfield',
  },
});

const REGISTERED = record({
  ...APPROVED,
  status: 'LEDGER_PENDING',
  party: {
    preparationId: 'prep',
    partyId: 'whitfield::1220aa',
    confirmed: true,
    publicKey: 'MCowBQYDK2Vw',
    publicKeyFingerprint: '1220aa',
    multiHash: '1220ff',
    synchronizerId: 'global-domain::1220dd',
    status: 'CONFIRMED',
    participantId: 'venue-participant::1220pp',
    topologyTransactions: ['CgUKA2Fh'],
  },
  ledgerSteps: [step({ key: 'attestation' })],
});

const ATTESTED = record({
  ...REGISTERED,
  status: 'LEDGER_SUBMITTING',
  ledgerSteps: [
    step({ key: 'attestation', status: 'CONFIRMED', contractId: CONTRACT_ID, issuer: 'venue' }),
    step({ key: 'access:pool-usdc-eurc', status: 'SUBMITTING' }),
  ],
});

describe('what counts as news', () => {
  it('announces an application arriving after a successful empty reading', () => {
    expect(noticesBetween(null, record())).toEqual([
      {
        kind: `${REGISTERED.id}:application`,
        title: 'Application submitted',
        detail: 'Waiting for the operator review.',
      },
    ]);
    expect(noticesBetween(record({ id: 'other' }), ATTESTED)).toEqual([]);
  });

  it('announces an approval without repeating the next action', () => {
    const [notice] = noticesBetween(record(), APPROVED);
    expect(notice?.kind).toBe(`${REGISTERED.id}:approved`);
    expect(notice?.title).toBe('Application approved');
    expect(notice?.detail).toBeUndefined();
  });

  it('announces a rejection without offering anything to sign', () => {
    const rejected = record({
      status: 'REJECTED',
      review: {
        decision: 'REJECTED',
        approvedPoolIds: [],
        reviewedBy: 'operator',
        reviewedAt: '2026-09-18T09:00:00Z',
        partyHint: null,
      },
    });
    const [notice] = noticesBetween(record(), rejected);
    expect(notice?.kind).toBe(`${REGISTERED.id}:rejected`);
    expect(notice?.contract).toBeUndefined();
  });

  it('announces the party once it is registered, naming it', () => {
    const [notice] = noticesBetween(APPROVED, REGISTERED);
    expect(notice?.kind).toBe(`${REGISTERED.id}:party`);
    expect(notice?.contract).toEqual({ label: 'Party ID', value: 'whitfield::1220aa' });
  });

  it('announces the attestation with its contract, even with access pending', () => {
    const [notice] = noticesBetween(REGISTERED, ATTESTED);
    expect(notice?.kind).toBe(`${REGISTERED.id}:attestation`);
    expect(notice?.contract).toEqual({ label: 'Attestation contract', value: CONTRACT_ID });
    expect(notice?.detail).toBeUndefined();
  });

  it('says nothing twice for the same change', () => {
    expect(noticesBetween(ATTESTED, ATTESTED)).toEqual([]);
    expect(noticesBetween(APPROVED, APPROVED)).toEqual([]);
  });

  it('carries every change that landed between two readings', () => {
    const kinds = noticesBetween(record(), ATTESTED).map((notice) => notice.kind);
    expect(kinds).toEqual([`${REGISTERED.id}:approved`, `${REGISTERED.id}:party`, `${REGISTERED.id}:attestation`]);
    expect(noticesBetween(null, ATTESTED).map((notice) => notice.kind)).toEqual([
      `${REGISTERED.id}:application`,
      ...kinds,
    ]);
  });

  it('announces each unresolved ledger step even when the aggregate status stays unresolved', () => {
    const attestationUnknown = record({
      ...REGISTERED,
      status: 'LEDGER_UNRESOLVED',
      ledgerSteps: [step({ key: 'attestation', status: 'UNRESOLVED' }), step({ key: 'access:pool-usdc-eurc' })],
    });
    const accessUnknown = record({
      ...attestationUnknown,
      ledgerSteps: [
        step({ key: 'attestation', status: 'CONFIRMED', contractId: CONTRACT_ID, issuer: 'venue' }),
        step({ key: 'access:pool-usdc-eurc', status: 'UNRESOLVED' }),
      ],
    });

    const first = noticesBetween(REGISTERED, attestationUnknown).filter((notice) => notice.tone === 'warning');
    const second = noticesBetween(attestationUnknown, accessUnknown).filter((notice) => notice.tone === 'warning');
    expect(first).toEqual([
      expect.objectContaining({
        kind: `${REGISTERED.id}:ledger:attestation:UNRESOLVED`,
        title: 'Onboarding ledger outcome unknown',
      }),
    ]);
    expect(second).toEqual([
      expect.objectContaining({
        kind: `${REGISTERED.id}:ledger:access:pool-usdc-eurc:UNRESOLVED`,
        title: 'Onboarding ledger outcome unknown',
      }),
    ]);
    expect(noticesBetween(accessUnknown, accessUnknown)).toEqual([]);
  });
});

function renderTrader(initial: Onboarding) {
  let answer = initial;
  const client = testClient({
    me: () => Promise.resolve(DAVID),
    onboarding: { mine: () => Promise.resolve(answer) },
    pools: {
      list: () => Promise.resolve([{ poolId: 'pool-usdc-eurc', name: 'USDC / EURC', paused: false, pausedAt: null }]),
    },
    activity: () => Promise.resolve({ items: [], nextCursor: null }),
    tokens: {
      faucetStatus: () =>
        Promise.resolve({ ...FAUCET_AVAILABLE, status: 'AVAILABLE', updateId: null, errorCode: null, error: null }),
    },
  });
  const session = keycloakSession(DAVID);
  render(
    <DexProvider client={client} session={session}>
      <App />
    </DexProvider>,
  );
  const user = userEvent.setup();
  return {
    user,
    update: async (next: Onboarding) => {
      answer = next;
      // Returning to a visible tab asks each global feed once, independently
      // of the currently selected page.
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    },
  };
}

async function openNotifications(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: /^Notifications/ }));
  return screen.findByRole('dialog', { name: 'Notifications' });
}

describe('onboarding news in the shared notification center', () => {
  it('announces a confirmed approval once through the global polite live region', async () => {
    const { update } = renderTrader(record());
    await screen.findByText('Waiting for the venue operator');
    const steps = within(screen.getByRole('list', { name: 'Onboarding steps' }));
    expect(steps.getByText('Venue review: current')).toHaveAttribute('aria-current', 'step');
    await update(APPROVED);
    const live = screen.getByRole('status', { name: 'Updates' });
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(await within(live).findByText('Application approved')).toBeInTheDocument();
    expect(await screen.findByText('Register your party')).toBeInTheDocument();
    expect(screen.queryByText('Waiting for the venue operator')).not.toBeInTheDocument();
    expect(steps.getByText('Register party: current')).toHaveAttribute('aria-current', 'step');
    expect(steps.getByText('Venue approved: complete')).not.toHaveAttribute('aria-current');
    expect(steps.getByText('Confirm access: pending')).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeInTheDocument();
    await update(APPROVED);
    expect(within(live).getAllByText('Application approved')).toHaveLength(1);
  });

  it('keeps announcements across pages and after the short toast is dismissed', async () => {
    const { user, update } = renderTrader(record());
    await screen.findByText('Waiting for the venue operator');
    await update(APPROVED);
    await user.click(await screen.findByRole('button', { name: 'Dismiss notification: Application approved' }));
    await goTo(user, 'Onboarding');
    await screen.findByRole('heading', { name: 'Onboarding', level: 1 });
    const panel = await openNotifications(user);
    expect(within(panel).getByText('Application approved')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeInTheDocument();
  });

  it('keeps contract identifiers out of the toast and the collapsed history item', async () => {
    const { user, update } = renderTrader(REGISTERED);
    await screen.findByText('Finishing on the ledger');
    await update(ATTESTED);
    const live = screen.getByRole('status', { name: 'Updates' });
    expect(await within(live).findByText('KYC attestation confirmed')).toBeInTheDocument();
    expect(within(live).queryByText(CONTRACT_ID)).not.toBeInTheDocument();
    const panel = await openNotifications(user);
    expect(within(panel).queryByText(CONTRACT_ID)).not.toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: /Details/ }));
    expect(within(panel).getByText(CONTRACT_ID)).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Copy' })).toBeInTheDocument();
  });

  it('does not resurrect dismissed history entries after another reading', async () => {
    const { user, update } = renderTrader(record());
    await screen.findByText('Waiting for the venue operator');
    await update(APPROVED);
    const panel = await openNotifications(user);
    await user.click(within(panel).getByRole('button', { name: 'Dismiss: Application approved' }));
    await update(APPROVED);
    expect(within(panel).queryByText('Application approved')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument();
  });

  it('starts quietly at sign-in and still offers the existing receipt after a reload', async () => {
    const first = renderTrader(ATTESTED);
    await goTo(first.user, 'Onboarding');
    await screen.findByRole('button', { name: /^KYC attestation/ });
    expect(screen.getByRole('status', { name: 'Updates' })).toBeEmptyDOMElement();
    cleanup();
    const { user } = renderTrader(ATTESTED);
    await goTo(user, 'Onboarding');
    await user.click(await screen.findByRole('button', { name: /^KYC attestation/ }));
    expect(await screen.findByText(CONTRACT_ID)).toBeInTheDocument();
    expect(screen.queryByText('KYC attestation confirmed')).not.toBeInTheDocument();
  });
});
