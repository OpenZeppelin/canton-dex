import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { DexProvider, type Session } from '../app/runtime';
import type { DemoApi } from '../lib/api/demo';
import type { DexClient } from '../lib/api/port';
import type { CantonWallet } from '../wallet/types';
import { keycloakSession, testClient } from './clients';
import { goTo } from './flows';
import { testWallet } from './wallets';
import { poolAccessRows } from '../features/onboarding/LedgerConfirmations';
import { TraderOnboarding } from '../features/onboarding/TraderOnboarding';
import type { LedgerStep, Onboarding, PoolSummary, Profile } from '../lib/api/types';
import { formatZonedDateTime } from '../lib/labels';

const DAVID: Profile = {
  accountId: 'b2e4f6a8-0000-4000-8000-000000000002',
  displayName: 'David Whitfield',
  role: 'TRADER',
  partyId: 'whitfield::1220aa',
};

const CONTRACT_ID = '00a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f';

function step(overrides: Partial<LedgerStep> & Pick<LedgerStep, 'key'>): LedgerStep {
  return {
    commandId: 'cmd-0001',
    status: 'PENDING',
    contractId: null,
    updateId: null,
    issuer: null,
    ...overrides,
  };
}

function onboardingWith(steps: LedgerStep[], status: Onboarding['status']): Onboarding {
  return {
    id: 'onb-0001',
    accountId: DAVID.accountId,
    application: {
      legalName: 'Whitfield Capital LLC',
      countryCode: 'US',
      documents: [],
      documentReferences: [],
    },
    status,
    partyMode: 'external',
    createdAt: '2026-09-18T08:00:00Z',
    review: {
      decision: 'APPROVED',
      approvedPoolIds: ['pool-usdc-eurc'],
      reviewedBy: 'acc-operator',
      reviewedAt: '2026-09-18T09:00:00Z',
      partyHint: 'whitfield',
    },
    party: {
      preparationId: 'prep-0001',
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
    ledgerSteps: steps,
    suggestedPartyHint: 'whitfield',
  };
}

const CONFIRMED_ATTESTATION = step({
  key: 'attestation',
  status: 'CONFIRMED',
  contractId: CONTRACT_ID,
  updateId: '1220update01',
  issuer: 'venue-operator::1220beef',
});

const USDC_EURC: PoolSummary = { poolId: 'pool-usdc-eurc', name: 'USDC / EURC', paused: false, pausedAt: null };

function renderDashboard(
  mine: () => Promise<Onboarding | null>,
  list: () => Promise<PoolSummary[]> = () => Promise.resolve([USDC_EURC]),
  access = false,
) {
  const client = testClient({
    me: () => Promise.resolve(DAVID),
    onboarding: { mine },
    pools: { list, access: () => Promise.resolve([{poolId: USDC_EURC.poolId, hasAccess: access, request: null}]) },
  });
  const session = keycloakSession(DAVID);
  render(
    <DexProvider client={client} session={session}>
      <App />
    </DexProvider>,
  );
  return userEvent.setup();
}

/**
 * Ledger confirmations fold their detail, so a reader opens a row before any of
 * it is on the screen. Returns the opened region.
 */
async function openRow(user: UserEvent, name: string): Promise<HTMLElement> {
  await user.click(await screen.findByRole('button', { name: new RegExp(`^${name}`) }));
  return screen.findByRole('region', { name: new RegExp(`^${name}`) });
}

const openProof = (user: UserEvent) => openRow(user, 'KYC attestation');

describe('the attestation receipt', () => {
  // The proof folds into the onboarding page's ledger confirmations.
  const PROOF = { name: /^KYC attestation/ };

  it('carries the whole contract identifier, its issuer, the party and the pools', async () => {
    const user = renderDashboard(() =>
      Promise.resolve(
        onboardingWith(
          [CONFIRMED_ATTESTATION, step({ key: 'access:pool-usdc-eurc', status: 'SUBMITTING' })],
          'LEDGER_SUBMITTING',
        ),
      ),
    );

    await goTo(user, 'Onboarding');
    const proof = await openProof(user);
    // The full identifier, not a shortened one a reader could not use.
    expect(within(proof).getByText(CONTRACT_ID)).toBeInTheDocument();
    expect(within(proof).getByText('venue-operator::1220beef')).toBeInTheDocument();
    expect(within(proof).getByText('whitfield::1220aa')).toBeInTheDocument();
    expect(within(proof).getByText('1220update01')).toBeInTheDocument();
    const access = await openRow(user, 'Pool access');
    expect(within(access).getByText('USDC / EURC')).toBeInTheDocument();
  });

  it('appears even while a pool access step is still unresolved', async () => {
    const user = renderDashboard(() =>
      Promise.resolve(
        onboardingWith(
          [CONFIRMED_ATTESTATION, step({ key: 'access:pool-usdc-eurc', status: 'UNRESOLVED' })],
          'LEDGER_UNRESOLVED',
        ),
      ),
    );

    // The onboarding is not complete, and the screen does not pretend it is.
    expect(await screen.findByText('Confirming a ledger command')).toBeInTheDocument();
    await goTo(user, 'Onboarding');
    expect(await screen.findByRole('button', PROOF)).toBeInTheDocument();
  });

  it('never labels a real ledger identifier simulated', async () => {
    const user = renderDashboard(() =>
      Promise.resolve(onboardingWith([CONFIRMED_ATTESTATION], 'LEDGER_PENDING')),
    );

    await goTo(user, 'Onboarding');
    const proof = await openProof(user);
    expect(proof.textContent).not.toMatch(/simulated|demo/i);
  });

  it('shows nothing before the attestation confirms', async () => {
    const user = renderDashboard(() =>
      Promise.resolve(onboardingWith([step({ key: 'attestation' })], 'LEDGER_PENDING')),
    );

    await screen.findByText('Finishing on the ledger');
    await goTo(user, 'Onboarding');
    expect(await screen.findByRole('heading', { name: 'Whitfield Capital LLC' })).toBeInTheDocument();
    // A pending attestation is a plain row with nothing to open.
    expect(screen.getByText('KYC attestation')).toBeInTheDocument();
    expect(screen.queryByRole('button', PROOF)).not.toBeInTheDocument();
  });

  it('keeps the confirmation once in the global notification center', async () => {
    let answer = onboardingWith([step({ key: 'attestation' })], 'LEDGER_PENDING');
    const user = renderDashboard(() => Promise.resolve(answer));

    await screen.findByText('Finishing on the ledger');
    expect(screen.queryByText('KYC attestation confirmed')).not.toBeInTheDocument();

    // The page and the global feed read independently. Both see the same
    // baseline before the venue confirms, and each refreshes on its interval.
    answer = onboardingWith([CONFIRMED_ATTESTATION], 'COMPLETED');
    await waitFor(() => expect(screen.queryByText('Finishing on the ledger')).not.toBeInTheDocument(), { timeout: 15_000 });
    await user.click(await screen.findByRole('button', { name: 'Notifications, 2 unread' }, { timeout: 15_000 }));
    const center = screen.getByRole('dialog', { name: 'Notifications' });
    expect(within(center).getAllByText('KYC attestation confirmed')).toHaveLength(1);
    expect(within(center).getByText('Onboarding completed')).toBeInTheDocument();
  });

  it('stays quiet when a reload already finds the attestation', async () => {
    const user = renderDashboard(() => Promise.resolve(onboardingWith([CONFIRMED_ATTESTATION], 'COMPLETED')));

    await goTo(user, 'Onboarding');
    expect(await screen.findByRole('button', PROOF)).toBeInTheDocument();
    expect(screen.queryByText('KYC attestation confirmed')).not.toBeInTheDocument();
  });
});

describe('what the dashboard treats as tradable', () => {
  it('counts only a confirmed access contract, not an approved pool', async () => {
    renderDashboard(() =>
      Promise.resolve(
        onboardingWith(
          [CONFIRMED_ATTESTATION, step({ key: 'access:pool-usdc-eurc', status: 'SUBMITTING' })],
          'LEDGER_SUBMITTING',
        ),
      ),
    );

    const pools = (await screen.findByRole('heading', { name: 'Pool access' })).closest<HTMLElement>('[data-slot="card"]')!;
    expect(await within(pools).findByText('No pool access yet')).toBeInTheDocument();
    expect(within(pools).queryByRole('button', { name: 'Trade USDC / EURC' })).not.toBeInTheDocument();
  });

  it('opens a pool the moment its access contract confirms, and follows the venue pausing it', async () => {
    const pausedAt = '2026-10-03T14:05:00Z';
    let catalogue = [USDC_EURC];
    renderDashboard(
      () =>
        Promise.resolve(
          onboardingWith(
            [
              CONFIRMED_ATTESTATION,
              step({ key: 'access:pool-usdc-eurc', status: 'CONFIRMED', contractId: '00access' }),
            ],
            'COMPLETED',
          ),
        ),
      () => Promise.resolve(catalogue),
      true,
    );

    const pools = (await screen.findByRole('heading', { name: 'Pool access' })).closest<HTMLElement>('[data-slot="card"]')!;
    expect(within(pools).getByText('USDC / EURC')).toBeInTheDocument();
    const trade = within(pools).getByRole('button', { name: 'Trade USDC / EURC' });
    expect(trade).toHaveAccessibleDescription('Active');

    // The catalogue is read again while the dashboard is on screen.
    catalogue = [{ ...USDC_EURC, paused: true, pausedAt }];
    await waitFor(() => expect(within(pools).getByText('Paused')).toBeInTheDocument(), { timeout: 5_000 });
    expect(within(pools).getByText(formatZonedDateTime(pausedAt))).toHaveAttribute('datetime', pausedAt);
    expect(trade).toHaveAccessibleDescription(`Paused since ${formatZonedDateTime(pausedAt)}`);
  });
});

describe('work already in flight', () => {
  it('is abandoned when the caller changes, so no answer lands on the wrong screen', async () => {
    const seen: AbortSignal[] = [];
    const client = testClient({
      me: () => Promise.resolve(DAVID),
      onboarding: {
        mine: (options) => {
          if (options?.signal) seen.push(options.signal);
          return new Promise(() => {});
        },
      },
      pools: { list: () => Promise.resolve([]) },
    });
    const session = keycloakSession(DAVID);
    const view = render(
      <DexProvider client={client} session={session}>
        <App />
      </DexProvider>,
    );

    await waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen[0]?.aborted).toBe(false);

    view.unmount();
    expect(seen[0]?.aborted).toBe(true);
  });

  it('asks the venue nothing while the tab is hidden', async () => {
    const mine = vi.fn(() => Promise.resolve(onboardingWith([step({ key: 'attestation' })], 'LEDGER_PENDING')));
    renderDashboard(mine);

    await waitFor(() => expect(mine).toHaveBeenCalled());
    const before = mine.mock.calls.length;

    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await new Promise((resolve) => setTimeout(resolve, 3_500));

    expect(mine.mock.calls.length).toBe(before);
  });
});

describe('the onboarding screen a trader waits on', () => {
  function renderOnboarding(
    onboarding: Onboarding | (() => Onboarding),
    demo: DemoApi | null = null,
    overrides: Partial<DexClient['onboarding']> = {},
    wallet?: CantonWallet,
  ) {
    const current = typeof onboarding === 'function' ? onboarding : () => onboarding;
    const client = testClient({
      me: () => Promise.resolve(DAVID),
      onboarding: { mine: () => Promise.resolve(current()), ...overrides },
      pools: { list: () => Promise.resolve([{ poolId: 'pool-usdc-eurc', name: 'USDC / EURC', paused: false, pausedAt: null }]) },
    });
    const session: Session = { mode: 'keycloak', current: DAVID, loading: false };
    render(
      <DexProvider client={client} session={session} demo={demo} wallet={wallet}>
        <TraderOnboarding />
      </DexProvider>,
    );
    return userEvent.setup();
  }

  it('reports a completed onboarding as a record, and offers no shortcut of its own', async () => {
    renderOnboarding(onboardingWith([CONFIRMED_ATTESTATION], 'COMPLETED'));

    expect(await screen.findByText('Completed')).toBeInTheDocument();
    // Navigation and the account overview offer the swap screen.
    expect(screen.queryByRole('button', { name: 'Request a swap' })).not.toBeInTheDocument();
  });

  it('carries the receipt on the page the reader is already on', async () => {
    const user = renderOnboarding(
      onboardingWith(
        [CONFIRMED_ATTESTATION, step({ key: 'access:pool-usdc-eurc', status: 'SUBMITTING' })],
        'LEDGER_SUBMITTING',
      ),
    );

    const proof = await openProof(user);
    expect(within(proof).getByText(CONTRACT_ID)).toBeInTheDocument();
    // KYC evidence is not the same as access, and each row says which is which.
    const access = await openRow(user, 'Pool access');
    const row = within(access).getByText('USDC / EURC').closest('li')!;
    expect(within(row).getByText('Submitting')).toBeInTheDocument();
  });

  it('keeps pool access current with grants and requests made after onboarding', () => {
    const onboarding = onboardingWith(
      [CONFIRMED_ATTESTATION, step({ key: 'access:pool-usdc-eurc', status: 'CONFIRMED', contractId: '00access' })],
      'COMPLETED',
    );
    const pending = {
      id: 'access-1', poolId: 'pool-btc-usdc', trader: 'whitfield::1220aa', displayName: 'Whitfield',
      status: 'PENDING' as const, createdAt: '2026-10-07T12:00:00Z', updatedAt: '2026-10-07T12:00:00Z',
    };
    const rows = poolAccessRows(onboarding, [
      { poolId: 'pool-usdc-eurc', hasAccess: true, request: null },
      { poolId: 'pool-cc-usdc', hasAccess: true, request: null },
      { poolId: 'pool-btc-usdc', hasAccess: false, request: pending },
      { poolId: 'pool-eth-usdc', hasAccess: false, request: null },
    ]);
    expect(rows.map(({ poolId, label }) => [poolId, label])).toEqual([
      ['pool-usdc-eurc', 'Confirmed'],
      ['pool-cc-usdc', 'Confirmed'],
      ['pool-btc-usdc', 'Requested'],
    ]);
  });

  it('runs the steps in the order the venue enforces', async () => {
    renderOnboarding(onboardingWith([CONFIRMED_ATTESTATION], 'COMPLETED'));

    await screen.findByText('Completed');
    const titles = Array.from(document.querySelectorAll('[data-slot="step-title"]')).map((node) => {
      const title = node.firstChild;
      if (!title) throw new Error('A step has no title node; the step markup changed.');
      return title.textContent;
    });
    expect(titles).toEqual([
      'Application submitted',
      'Compliance review',
      'Party registration',
      'Ledger confirmations',
    ]);
  });

  it('offers a way back when a refresh fails, without losing what is on screen', async () => {
    const answers: (Onboarding | Error)[] = [
      onboardingWith([step({ key: 'attestation' })], 'LEDGER_PENDING'),
      new Error('The venue is unreachable'),
    ];
    let call = 0;
    const mine = vi.fn(() => {
      const answer = answers[Math.min(call++, answers.length - 1)]!;
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    });
    const client = testClient({
      me: () => Promise.resolve(DAVID),
      onboarding: { mine },
      pools: { list: () => Promise.resolve([]) },
    });
    const session: Session = { mode: 'keycloak', current: DAVID, loading: false };
    render(
      <DexProvider client={client} session={session}>
        <TraderOnboarding />
      </DexProvider>,
    );
    const user = userEvent.setup();

    expect(await screen.findByRole('heading', { name: 'Whitfield Capital LLC' })).toBeInTheDocument();
    expect(await screen.findByText('Could not refresh', {}, { timeout: 8_000 })).toBeInTheDocument();
    // The progress the reader was watching is still there.
    expect(screen.getByText('Ledger confirmations')).toBeInTheDocument();

    const before = mine.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mine.mock.calls.length).toBeGreaterThan(before);
  });

  const PREPARED_PARTY = {
    preparationId: 'prep-0001',
    partyId: 'whitfield::1220aa',
    confirmed: false,
    publicKey: 'MCowBQYDK2Vw',
    publicKeyFingerprint: '1220aa',
    multiHash: '1220ff',
    synchronizerId: 'global-domain::1220dd',
    status: 'PREPARED' as const,
    participantId: 'venue-participant::1220pp',
    topologyTransactions: ['CgUKA2Fh'],
  };

  it('says a build with no wallet cannot register, rather than offering another way', async () => {
    renderOnboarding({ ...onboardingWith([], 'AWAITING_PARTY'), party: null });

    expect(await screen.findByText('No wallet configured')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Prepare|Register|Simulate/ })).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/external-party-signer|Signer response/);
  });

  it('says an Ed25519 preparation cannot be signed here, and changes nothing', async () => {
    renderOnboarding(
      { ...onboardingWith([], 'AWAITING_PARTY'), party: PREPARED_PARTY },
      null,
      {},
      testWallet(),
    );

    expect(await screen.findByText('Prepared with a key MetaMask cannot sign')).toBeInTheDocument();
    expect(screen.getByText(/start a new request/)).toBeInTheDocument();
    // The party it already holds is untouched, and nothing is resubmitted.
    expect(screen.queryByRole('button', { name: /Prepare|Register|Sign/ })).not.toBeInTheDocument();
  });

  it('never calls a demo identifier real', async () => {
    const demo = { pools: {}, swaps: {} } as unknown as DemoApi;
    const user = renderOnboarding(onboardingWith([CONFIRMED_ATTESTATION], 'COMPLETED'), demo);

    await openProof(user);
    // One notice covers every identifier in the ledger confirmations.
    expect(screen.getAllByText('Simulated ledger')).toHaveLength(1);
  });
});
