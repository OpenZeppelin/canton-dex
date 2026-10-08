import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { roleLabels } from '../lib/labels';
import { goTo, openRow, submitApplication } from './flows';
import { renderApp } from './harness';
import { PHONE_WIDTH, setViewportWidth } from './viewport';

function nav(): HTMLElement {
  return screen.getByRole('navigation', { name: 'Sections' });
}

function sidebar(): HTMLElement {
  return nav().closest('aside')!;
}

function sections(): string[] {
  return within(nav()).getAllByRole('button').map((button) => button.textContent ?? '');
}

function activeSection(): string | undefined {
  return within(nav()).getAllByRole('button')
    .find((button) => button.getAttribute('aria-current') === 'page')?.textContent ?? undefined;
}

async function drawer(user: ReturnType<typeof renderApp>['user']) {
  await screen.findByRole('heading', { name: 'Portfolio', level: 1 });
  await user.click(screen.getByRole('button', { name: 'Menu' }));
  return screen.findByRole('dialog', { name: 'Navigation' });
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
  it('offers each role only its own sections', async () => {
    const { actAs } = renderApp();
    await screen.findByRole('navigation', { name: 'Sections' });
    expect(sections()).toEqual(['Swap', 'Pools', 'Portfolio']);
    expect(within(screen.getByRole('navigation', { name: 'Account' })).getByRole('button', { name: 'Onboarding' })).toBeInTheDocument();

    await actAs('Venue Operations');
    expect(sections()).toEqual(['Onboarding requests', 'Pools', 'Pool access']);
    expect(screen.queryByRole('button', { name: 'Swap' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Portfolio' })).not.toBeInTheDocument();
  });

  it('marks the section the reader is in', async () => {
    const { user } = renderApp();
    await screen.findByRole('navigation', { name: 'Sections' });
    expect(activeSection()).toBe('Portfolio');
    await goTo(user, 'Swap');
    expect(activeSection()).toBe('Swap');
    expect(await screen.findByRole('heading', { name: 'Swap', level: 1 })).toBeInTheDocument();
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
    await goTo(user, 'Swap');
    await actAs('Venue Operations');
    expect(activeSection()).toBe('Onboarding requests');
    expect(screen.queryByRole('heading', { name: 'Swap', level: 1 })).not.toBeInTheDocument();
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
    expect(sections()).toEqual(['Swap', 'Pools', 'Portfolio']);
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
    expect(sections()).toEqual(['Swap', 'Pools', 'Portfolio']);
    expect(screen.queryByRole('dialog', { name: 'Navigation' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Menu' })).not.toBeInTheDocument();
    await waitFor(() => expect(sidebar()).toContainElement(document.activeElement as HTMLElement));
    expect(screen.getByRole('button', { name: 'Account and settings' })).toBeInTheDocument();
  });
});
