import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { DexProvider } from '../app/runtime';
import { roleLabels } from '../lib/labels';
import { keycloakSession, operatedBy, testClient } from './clients';
import { goTo, openRow, submitApplication } from './flows';
import { renderApp } from './harness';
import { PHONE_WIDTH, setViewportWidth } from './viewport';
import { BALANCES, FAUCET_AVAILABLE, onboarded, TRADER } from './venue-fixtures';

function nav(): HTMLElement {
  return screen.getByRole('navigation', { name: 'Sections' });
}

function sidebar(): HTMLElement {
  return nav().closest('aside')!;
}

function sections(): string[] {
  return within(nav())
    .getAllByRole('button')
    .map((button) => button.textContent ?? '');
}

function activeSection(): string | undefined {
  return (
    within(nav())
      .getAllByRole('button')
      .find((button) => button.getAttribute('aria-current') === 'page')?.textContent ?? undefined
  );
}

async function drawer(user: ReturnType<typeof renderApp>['user']) {
  await screen.findByRole('heading', { name: 'Portfolio', level: 1 });
  await user.click(screen.getByRole('button', { name: 'Menu' }));
  return screen.findByRole('dialog', { name: 'Navigation' });
}

function renderVenueApp() {
  const noActivity = async () => ({ items: [], nextCursor: null });
  const client = testClient({
    onboarding: { mine: async () => onboarded() },
    pools: { list: async () => [], access: async () => [] },
    tokens: {
      balances: async () => BALANCES,
      faucetStatus: async () => ({
        ...FAUCET_AVAILABLE,
        status: 'COMPLETED',
        updateId: null,
        errorCode: null,
        error: null,
      }),
    },
    activity: noActivity,
    swaps: { activity: noActivity },
    lp: {
      positions: async () => ({ items: [], asOfOffset: 0 }),
      deposits: noActivity,
      withdrawals: noActivity,
    },
  });
  render(
    <DexProvider client={client} session={keycloakSession(TRADER)}>
      <App />
    </DexProvider>,
  );
  return userEvent.setup();
}

describe('the demo warning', () => {
  it('stays where everything on screen is made up', async () => {
    renderApp();
    await screen.findByRole('navigation', { name: 'Sections' });
    expect(screen.getByText('Demo session')).toBeInTheDocument();
    expect(screen.getByText(/Simulated identities, signatures and ledger results/)).toBeInTheDocument();
  });
});

describe('the sidebar', () => {
  it('opens account children for navigation while the Account overview label keeps its own route', async () => {
    const user = renderVenueApp();
    expect(await screen.findByRole('heading', { name: 'Account overview', level: 1 })).toBeInTheDocument();
    const account = screen.getByRole('navigation', { name: 'Account' });
    expect(within(account).getByRole('button', { name: 'Expand Account overview' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    for (const label of ['Onboarding', 'Canton key index']) {
      expect(within(account).queryByRole('button', { name: label })).not.toBeInTheDocument();
    }

    for (const label of ['Onboarding', 'Canton key index']) {
      await goTo(user, label);
      expect(await screen.findByRole('heading', { name: label, level: 1 })).toBeInTheDocument();
      expect(within(account).getByRole('button', { name: label })).toHaveAttribute('aria-current', 'page');
      expect(within(account).getByRole('button', { name: 'Collapse Account overview' })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      await user.click(within(account).getByRole('button', { name: 'Collapse Account overview' }));
      expect(within(account).queryByRole('button', { name: label })).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { name: label, level: 1 })).toBeInTheDocument();
    }

    await user.click(within(account).getByRole('button', { name: 'Account overview' }));
    expect(await screen.findByRole('heading', { name: 'Account overview', level: 1 })).toBeInTheDocument();
    expect(within(account).getByRole('button', { name: 'Account overview' })).toHaveAttribute('aria-current', 'page');
    expect(within(account).getByRole('button', { name: 'Expand Account overview' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('reveals a child restored from the saved account route', async () => {
    window.sessionStorage.setItem(
      `dex:workspace:keycloak:${TRADER.accountId}:${TRADER.role}`,
      JSON.stringify({ name: 'trader-key-index' }),
    );
    renderVenueApp();

    expect(await screen.findByRole('heading', { name: 'Canton key index', level: 1 })).toBeInTheDocument();
    const account = within(screen.getByRole('navigation', { name: 'Account' }));
    expect(account.getByRole('button', { name: 'Canton key index' })).toHaveAttribute('aria-current', 'page');
    expect(account.getByRole('button', { name: 'Collapse Account overview' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('offers each role only its own sections', async () => {
    const { actAs } = renderApp();
    await screen.findByRole('navigation', { name: 'Sections' });
    expect(sections()).toEqual(['Trade', 'Pools', 'Portfolio']);
    expect(
      within(screen.getByRole('navigation', { name: 'Account' })).getByRole('button', { name: 'Onboarding' }),
    ).toBeInTheDocument();

    await actAs('Venue Operations');
    expect(sections()).toEqual(['Onboarding requests', 'Pools', 'Pool access']);
    expect(screen.queryByRole('button', { name: 'Trade' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Portfolio' })).not.toBeInTheDocument();
  });

  it('marks the section the reader is in', async () => {
    const { user } = renderApp();
    await screen.findByRole('navigation', { name: 'Sections' });
    expect(activeSection()).toBe('Portfolio');
    await goTo(user, 'Trade');
    expect(activeSection()).toBe('Trade');
    expect(await screen.findByRole('heading', { name: 'Trade', level: 1 })).toBeInTheDocument();
  });

  it('focuses each section heading on navigation and leaves focus in controls during refreshes', async () => {
    const { user, actAs } = renderApp();
    expect(await screen.findByRole('heading', { name: 'Portfolio', level: 1 })).toHaveFocus();
    await goTo(user, 'Trade');
    expect(await screen.findByRole('heading', { name: 'Trade', level: 1 })).toHaveFocus();
    await goTo(user, 'Pools');
    expect(await screen.findByRole('heading', { name: 'Pools', level: 1 })).toHaveFocus();

    const search = screen.getByRole('searchbox', { name: 'Search pools' });
    await user.type(search, 'TBILL');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(search).toHaveFocus();
    expect(search).toHaveValue('TBILL');

    await actAs('Venue Operations');
    await goTo(user, 'Pools');
    expect(await screen.findByRole('heading', { name: 'Pools', level: 1 })).toHaveFocus();
    await goTo(user, 'Onboarding requests');
    expect(await screen.findByRole('heading', { name: 'Onboarding requests', level: 1 })).toHaveFocus();
  });

  it('focuses the DVV section on first load and navigation without stealing focus on a poll', async () => {
    const listPoolProposals = vi.fn(() => Promise.resolve([]));
    const client = testClient({
      governance: { status: operatedBy('operator::test'), listPoolProposals },
    });
    render(
      <DexProvider
        client={client}
        session={keycloakSession({
          accountId: 'acc-dvv',
          displayName: 'Pool Authority',
          role: 'DVV',
          partyId: 'dvv::test',
        })}
      >
        <App />
      </DexProvider>,
    );
    const user = userEvent.setup();
    expect(await screen.findByRole('heading', { name: 'New pool proposals', level: 1 })).toHaveFocus();
    await goTo(user, 'Active pools');
    expect(await screen.findByRole('heading', { name: 'Active pools', level: 1 })).toHaveFocus();
    await goTo(user, 'New pool proposals');
    expect(await screen.findByRole('heading', { name: 'New pool proposals', level: 1 })).toHaveFocus();

    const filter = screen.getByRole('button', { name: 'Open' });
    await user.click(filter);
    const reads = listPoolProposals.mock.calls.length;
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(listPoolProposals.mock.calls.length).toBeGreaterThan(reads));
    expect(filter).toHaveFocus();
  });

  it('keeps the parent section marked inside a detail view', async () => {
    const { user, actAs } = renderApp();
    await actAs('Venue Operations');
    await goTo(user, 'Pools');
    expect(activeSection()).toBe('Pools');
    await openRow(user, 'TBILL / USDC');
    expect(await screen.findByRole('heading', { name: 'TBILL / USDC' })).toBeInTheDocument();
    expect(activeSection()).toBe('Pools');
  });

  it('carries the identity, role and way out inside the account menu', async () => {
    const { user, actAs } = renderApp();
    await screen.findByRole('navigation', { name: 'Sections' });
    await user.click(within(sidebar()).getByRole('button', { name: 'Account and settings' }));
    expect(screen.getByLabelText('Demo identity')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await actAs('Venue Operations');
    if (!screen.queryByLabelText('Demo identity')) {
      await user.click(screen.getByRole('button', { name: 'Account and settings' }));
    }
    const account = within(screen.getByRole('dialog', { name: 'Account and settings' }));
    expect(account.getByLabelText('Demo identity')).toHaveTextContent('Venue Operations · ' + roleLabels.OPERATOR);
    expect(account.getByRole('button', { name: 'Reset demo data' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Switch to (dark|light) theme/ })).toBeInTheDocument();
  });

  it('sends a role to its first screen without rendering another role’s screen', async () => {
    const { user, actAs } = renderApp();
    await goTo(user, 'Trade');
    await actAs('Venue Operations');
    expect(activeSection()).toBe('Onboarding requests');
    expect(screen.queryByRole('heading', { name: 'Trade', level: 1 })).not.toBeInTheDocument();
  });

  it('keeps an onboarding detail view on its parent section', async () => {
    const { user, actAs } = renderApp();
    await submitApplication(user);
    await actAs('Venue Operations');
    await openRow(user, 'Acme Trading Ltd');
    expect(await screen.findByRole('heading', { name: 'Acme Trading Ltd' })).toBeInTheDocument();
    expect(activeSection()).toBe('Onboarding requests');
  });
});

describe('the sidebar on a narrow viewport', () => {
  it('hides behind a menu button and opens on demand', async () => {
    setViewportWidth(PHONE_WIDTH);
    const { user } = renderApp();
    await screen.findByRole('heading', { name: 'Portfolio', level: 1 });
    const trigger = screen.getByRole('button', { name: 'Menu' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('navigation', { name: 'Sections' })).not.toBeInTheDocument();
    const panel = await drawer(user);
    expect(panel).toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(sections()).toEqual(['Trade', 'Pools', 'Portfolio']);
  });

  it('moves focus into the drawer and returns it on Escape', async () => {
    setViewportWidth(PHONE_WIDTH);
    const { user } = renderApp();
    const panel = await drawer(user);
    expect(panel).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Navigation' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Menu' })).toHaveFocus();
  });

  it('offers a close button inside the drawer', async () => {
    setViewportWidth(PHONE_WIDTH);
    const { user } = renderApp();
    const panel = await drawer(user);
    await user.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Navigation' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Menu' })).toHaveFocus();
  });

  it('closes when the reader clicks outside the drawer', async () => {
    setViewportWidth(PHONE_WIDTH);
    const { user } = renderApp();
    const panel = await drawer(user);
    const overlay = panel.previousElementSibling;
    if (!(overlay instanceof HTMLElement)) throw new Error('The navigation dialog has no overlay.');
    await user.pointer({ keys: '[MouseLeft]', target: overlay });
    expect(screen.queryByRole('dialog', { name: 'Navigation' })).not.toBeInTheDocument();
  });

  it('keeps keyboard focus inside the drawer', async () => {
    setViewportWidth(PHONE_WIDTH);
    const { user } = renderApp();
    const panel = await drawer(user);
    const controls = within(panel).getAllByRole('button');
    await user.tab({ shift: true });
    expect(panel).toContainElement(document.activeElement as HTMLElement);
    for (let press = 0; press <= controls.length; press += 1) await user.tab();
    expect(document.activeElement).not.toBe(document.body);
    expect(panel).toContainElement(document.activeElement as HTMLElement);
  });

  it('closes once the reader picks a section', async () => {
    setViewportWidth(PHONE_WIDTH);
    const { user } = renderApp();
    const panel = await drawer(user);
    await user.click(within(panel).getByRole('button', { name: 'Onboarding' }));
    expect(screen.queryByRole('dialog', { name: 'Navigation' })).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Onboarding', level: 1 })).toBeInTheDocument();
  });

  it('returns to a column once the viewport grows', async () => {
    setViewportWidth(PHONE_WIDTH);
    const { user } = renderApp();
    await drawer(user);
    await act(async () => setViewportWidth(1280));
    expect(sections()).toEqual(['Trade', 'Pools', 'Portfolio']);
    expect(screen.queryByRole('dialog', { name: 'Navigation' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Menu' })).not.toBeInTheDocument();
    await waitFor(() => expect(sidebar()).toContainElement(document.activeElement as HTMLElement));
    expect(screen.getByRole('button', { name: 'Account and settings' })).toBeInTheDocument();
  });
});
