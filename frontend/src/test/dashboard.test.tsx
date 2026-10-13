import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { DexProvider, type Session } from '../app/runtime';
import type { DemoApi } from '../lib/api/demo';
import type { DexClient } from '../lib/api/port';
import type { Profile } from '../lib/api/types';
import { createFixtureBackend } from '../mocks/client';
import { approveForPool, goTo, LEDGER_WAIT, onboardAlice, openRow, registerParty, submitApplication } from './flows';
import { renderApp } from './harness';

// Lifecycle scenarios use a short passive cadence. polling.test.ts and
// settlement-polling.test.tsx verify production timing with fake clocks.
vi.mock('../app/polling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../app/polling')>();
  return {
    ...actual,
    BACKGROUND_POLL_MS: actual.PENDING_OPERATION_POLL_MS,
    pollingInterval: () => actual.PENDING_OPERATION_POLL_MS,
  };
});

const ALICE: Profile = { accountId: 'acc-trader-alice', displayName: 'Alice Carter', role: 'TRADER', partyId: null };

function card(title: string): HTMLElement {
  return screen.getByText(title).closest<HTMLElement>('[data-slot="card"]')!;
}

describe('the trader dashboard', () => {
  it('is where a trader lands, and names the first thing to do', async () => {
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Portfolio' })).toBeInTheDocument();
    expect(await screen.findByText('Start your onboarding')).toBeInTheDocument();
    expect(screen.queryByText('Not started')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start onboarding' })).toBeInTheDocument();
    const progress = within(screen.getByRole('group', { name: 'Onboarding progress' }));
    const steps = within(progress.getByRole('list', { name: 'Onboarding steps' }));
    expect(steps.getByText('Your details: current')).toHaveAttribute('aria-current', 'step');
    expect(steps.getAllByRole('listitem')).toHaveLength(4);
    expect(progress.queryAllByRole('button')).toHaveLength(0);
  });

  it('lists no pools before the ledger grants access', async () => {
    renderApp();

    await screen.findByText('Start your onboarding');
    expect(await within(card('Pool access')).findByText('No pool access yet')).toBeInTheDocument();
    expect(within(card('Pool access')).queryByText('USDC / EURC')).not.toBeInTheDocument();
    expect(within(card('Pool access')).getByRole('button', { name: 'Browse pools' })).toBeInTheDocument();
    expect(within(card('Your swap requests')).getByText('No requests yet')).toBeInTheDocument();
  });

  it('sends the trader to onboarding, then lists their pools once they can trade', async () => {
    const { user, actAs } = renderApp();

    await user.click(await screen.findByRole('button', { name: 'Start onboarding' }));
    expect(await screen.findByText('Submit your application')).toBeInTheDocument();

    await onboardAlice(user, actAs);
    await goTo(user, 'Portfolio');

    expect(await within(card('Pool access')).findByRole('button', { name: 'Trade USDC / EURC' })).toBeInTheDocument();
    expect(screen.getByText('Onboarding complete')).toBeInTheDocument();
    const progress = within(screen.getByRole('group', { name: 'Onboarding progress' }));
    const steps = within(progress.getByRole('list', { name: 'Onboarding steps' }));
    expect(steps.getByText('Details sent: complete')).toBeInTheDocument();
    expect(steps.getByText('Venue approved: complete')).toBeInTheDocument();
    expect(steps.getByText('Party ready: complete')).toBeInTheDocument();
    expect(steps.getByText('Access confirmed: complete')).toBeInTheDocument();
    for (const step of steps.getAllByRole('listitem')) expect(step).not.toHaveAttribute('aria-current');
    expect(progress.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByText('You can trade')).not.toBeInTheDocument();
  });

  it('opens the swap screen on the pool the trader picked, not on the first one', async () => {
    const { user, actAs } = renderApp();

    await submitApplication(user);
    await actAs('Venue Operations');
    await openRow(user, 'Acme Trading Ltd');
    await user.click(await screen.findByRole('checkbox', { name: /USDC \/ EURC/ }));
    await user.click(screen.getByRole('checkbox', { name: /CC \/ USDC/ }));
    await user.click(screen.getByRole('button', { name: 'Accept with 2 pools' }));
    await actAs('Alice Carter');
    await goTo(user, 'Onboarding');
    await registerParty(user);
    await screen.findByText('Completed', {}, LEDGER_WAIT);
    await goTo(user, 'Portfolio');

    // The second card, so landing on the first pool would prove nothing.
    await user.click(await screen.findByRole('button', { name: 'Trade CC / USDC' }, LEDGER_WAIT));

    // The listbox shows the pool it landed on, rather than a form value.
    expect(await screen.findByLabelText('Pool')).toHaveTextContent('CC / USDC');
  });

  it('shows a swap submitted elsewhere as soon as the trader returns', async () => {
    const { user, actAs } = renderApp();
    await onboardAlice(user, actAs);

    await goTo(user, 'Portfolio');
    expect(within(card('Your swap requests')).getByText('No requests yet')).toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: 'Trade USDC / EURC' }));
    await user.type(await screen.findByLabelText('Amount in (USDC)'), '25000');
    await user.click(screen.getByRole('button', { name: 'Request quote' }));
    await user.click(await screen.findByRole('button', { name: 'Confirm these details' }));
    await user.click(await screen.findByRole('button', { name: 'Approve and submit' }));
    await screen.findByText('Request', { selector: 'dt' });

    await goTo(user, 'Portfolio');

    const requests = within(card('Your swap requests'));
    const row = (await requests.findByText('USDC / EURC')).closest('tr')!;
    expect(within(row).getByText('25,000.00 USDC')).toBeInTheDocument();
    expect(within(row).getByText('Awaiting settlement')).toBeInTheDocument();
    // Nothing is settled and nothing is credited.
    expect(requests.queryByText(/received|credited|balance/i)).not.toBeInTheDocument();
  });

  it('opens the pools as the ledger finishes, without navigating away', async () => {
    const { user, actAs } = renderApp();

    await submitApplication(user);
    await actAs('Venue Operations');
    await openRow(user, 'Acme Trading Ltd');
    await approveForPool(user, 'USDC / EURC');
    await actAs('Alice Carter');
    await goTo(user, 'Onboarding');
    await registerParty(user);
    await goTo(user, 'Portfolio');

    // The poll completes the onboarding; the pool list has to follow it, on
    // this screen, without the reader navigating away and back.
    expect(
      await within(card('Pool access')).findByRole('button', { name: 'Trade USDC / EURC' }, LEDGER_WAIT),
    ).toBeInTheDocument();
  });

  it('never carries one trader’s requests onto another’s dashboard', async () => {
    const { user, actAs } = renderApp();
    await onboardAlice(user, actAs);

    await goTo(user, 'Portfolio');
    await user.click(await screen.findByRole('button', { name: 'Trade USDC / EURC' }));
    await user.type(await screen.findByLabelText('Amount in (USDC)'), '25000');
    await user.click(screen.getByRole('button', { name: 'Request quote' }));
    await user.click(await screen.findByRole('button', { name: 'Confirm these details' }));
    await user.click(await screen.findByRole('button', { name: 'Approve and submit' }));
    await screen.findByText('Request', { selector: 'dt' });

    await actAs('Bob Sullivan');

    // Before Bob's own answer lands, Alice's record is already off the screen.
    expect(screen.queryByText('You can trade')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Trade USDC / EURC' })).not.toBeInTheDocument();

    await goTo(user, 'Portfolio');

    // Bob has his own request and none of Alice's grants.
    expect(await screen.findByText('Waiting for the venue operator')).toBeInTheDocument();
    expect(within(card('Your swap requests')).getByText('No requests yet')).toBeInTheDocument();
    expect(await within(card('Pool access')).findByText('No pool access yet')).toBeInTheDocument();
    expect(within(card('Pool access')).queryByText('USDC / EURC')).not.toBeInTheDocument();
  });
});

describe('a dashboard the venue cannot serve', () => {
  function brokenDashboard(overrides: {
    onboarding?: Partial<DexClient['onboarding']>;
    pools?: Partial<DexClient['pools']>;
    swaps?: Partial<DemoApi['swaps']>;
  }) {
    const backend = createFixtureBackend({ latencyMs: 0 });
    const alice = backend.clientFor(ALICE.accountId)!;
    const client: DexClient = {
      ...alice.client,
      onboarding: { ...alice.client.onboarding, ...overrides.onboarding },
      pools: { ...alice.client.pools, ...overrides.pools },
    };
    const demo: DemoApi = {
      ...alice.demo,
      swaps: { ...alice.demo.swaps, ...overrides.swaps },
    };
    const session: Session = { mode: 'demo', current: ALICE, loading: false };
    render(
      <DexProvider client={client} session={session} demo={demo}>
        <App />
      </DexProvider>,
    );
    return userEvent.setup();
  }

  it('reports a failed pool catalogue without claiming there are none', async () => {
    brokenDashboard({
      pools: { list: () => Promise.reject(new Error('The venue is unreachable')) },
    });

    expect(await screen.findByText('Something went wrong')).toBeInTheDocument();
    expect(screen.getByText('The venue is unreachable')).toBeInTheDocument();
    expect(screen.queryByText('No pools yet')).not.toBeInTheDocument();
  });

  it('reports a failed request list and offers a retry', async () => {
    let attempts = 0;
    const user = brokenDashboard({
      swaps: {
        listRequests: () => {
          attempts += 1;
          return Promise.reject(new Error('The venue is unreachable'));
        },
      },
    });

    const failed = (await screen.findAllByText('Something went wrong'))[0]!;
    await user.click(
      within(failed.closest<HTMLElement>('[data-slot="card"]')!).getByRole('button', { name: 'Try again' }),
    );
    expect(attempts).toBeGreaterThan(1);
    expect(screen.queryByText('No requests yet')).not.toBeInTheDocument();
  });

  it('keeps the page when the onboarding call fails, and offers a retry', async () => {
    let attempts = 0;
    const user = brokenDashboard({
      onboarding: {
        mine: () => {
          attempts += 1;
          return Promise.reject(new Error('The venue is unreachable'));
        },
      },
    });

    // The rest of the screen survives, so the reader keeps their bearings.
    expect(await screen.findByRole('heading', { name: 'Portfolio' })).toBeInTheDocument();
    expect(screen.getByText('Pools')).toBeInTheDocument();
    // Nothing claims a next step the venue never reported.
    expect(screen.queryByText('Start your onboarding')).not.toBeInTheDocument();

    const failed = screen.getByText('Something went wrong').closest<HTMLElement>('[data-slot="card"]')!;
    await user.click(within(failed).getByRole('button', { name: 'Try again' }));
    expect(attempts).toBeGreaterThan(1);
  });
});
