import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sidebar } from '../app/Sidebar';
import { DOCS_HOME } from '../features/docs/routes';
import { FAUCET_SECTION } from '../features/tokens/navigation';
import { goTo } from './flows';
import { renderApp } from './harness';
import { PHONE_WIDTH, setViewportWidth } from './viewport';

const KEY = 'canton-dex.sidebar';
const ACCOUNT_CHILDREN = [
  { id: 'trader-onboarding', label: 'Onboarding' },
  { id: 'trader-key-index', label: 'Canton key index' },
];

function accountSidebar() {
  const props = {
    items: [
      { id: 'trader-swap', label: 'Trade' },
      { id: FAUCET_SECTION, label: 'Faucet' },
      { id: 'trader-dashboard', label: 'Account overview', group: 'Account' },
      ...ACCOUNT_CHILDREN.map((item) => ({ ...item, group: 'Account', parent: 'trader-dashboard' })),
    ],
    onSelect: vi.fn<(id: string) => void>(),
    docs: { active: false, onSelect: vi.fn() },
    account: () => null,
    dark: false,
    onToggleTheme: vi.fn(),
  };
  const view = render(<Sidebar {...props} activeId="trader-swap" />);
  return {
    user: userEvent.setup(),
    onSelect: props.onSelect,
    navigate: (activeId: string) =>
      view.rerender(<Sidebar {...props} items={props.items.map((item) => ({ ...item }))} activeId={activeId} />),
  };
}

function sections() {
  return screen.getByRole('navigation', { name: 'Sections' });
}

async function collapsed() {
  const { user } = renderApp();
  await screen.findByRole('navigation', { name: 'Sections' });
  await user.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
  return user;
}

afterEach(() => window.history.replaceState(null, '', '/'));

describe('the collapsible sidebar', () => {
  it('collapses to named icons, keeps navigating and expands again', async () => {
    const user = await collapsed();
    const buttons = within(sections()).getAllByRole('button');
    expect(buttons.map((button) => button.textContent)).toEqual(['Trade', 'Pools', 'Portfolio']);
    for (const button of buttons) expect(within(button).getByText(button.textContent!)).toHaveClass('sr-only');

    await goTo(user, 'Trade');
    expect(await screen.findByRole('heading', { name: 'Trade', level: 1 })).toBeInTheDocument();
    expect(within(sections()).getByRole('button', { name: 'Trade' })).toHaveAttribute('aria-current', 'page');
    await user.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(within(sections()).getByText('Trade')).not.toHaveClass('sr-only');
    expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toBeInTheDocument();
  });

  it('reveals labels as it expands and keeps focus on the toggle', async () => {
    const user = await collapsed();
    await user.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toHaveFocus();
    expect(within(sections()).getByText('Trade')).not.toHaveClass('sr-only');
  });

  it('keeps keyboard focus on the toggle as it collapses and expands', async () => {
    const { user } = renderApp();
    await screen.findByRole('navigation', { name: 'Sections' });
    screen.getByRole('button', { name: 'Collapse sidebar' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toHaveFocus();
    await user.keyboard(' ');
    expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toHaveFocus();
  });

  it('names a rail icon when it takes keyboard focus', async () => {
    await collapsed();
    const swap = within(sections()).getByRole('button', { name: 'Trade' });
    await act(async () => swap.focus());
    expect(swap).toHaveFocus();
    expect(await screen.findByRole('tooltip', { name: 'Trade' })).toBeInTheDocument();
  });

  it('keeps identity, demo and theme controls one click away', async () => {
    const user = await collapsed();
    expect(screen.queryByLabelText('Demo identity')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Account and settings' }));
    const panel = await screen.findByRole('dialog', {
      name: 'Account and settings',
    });
    expect(within(panel).getByLabelText('Demo identity')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Reset demo data' })).toBeInTheDocument();
    const dark = document.documentElement.classList.contains('dark');
    await user.click(screen.getByRole('button', { name: /Switch to (dark|light) theme/ }));
    expect(document.documentElement.classList.contains('dark')).toBe(!dark);
  });

  it('opens the docs from the rail', async () => {
    const user = await collapsed();
    const developer = screen.getByRole('navigation', { name: 'Developer' });
    await user.click(within(developer).getByRole('button', { name: 'Docs' }));
    expect(await screen.findByRole('heading', { name: 'Docs', level: 1 })).toBeInTheDocument();
    expect(window.location.hash).toBe(DOCS_HOME);
    expect(within(developer).getByRole('button', { name: 'Docs' })).toHaveAttribute('aria-current', 'page');
  });

  it('remembers the choice for the next visit', async () => {
    await collapsed();
    expect(window.localStorage.getItem(KEY)).toBe('collapsed');
    cleanup();
    renderApp();
    await screen.findByRole('navigation', { name: 'Sections' });
    expect(await screen.findByRole('button', { name: 'Expand sidebar' })).toBeInTheDocument();
  });

  it('still collapses where the browser refuses storage', async () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    expect(() => window.localStorage).toThrow('Storage is disabled');
    await collapsed();
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toBeInTheDocument();
  });

  it('still collapses where the browser refuses to read the stored choice', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    await collapsed();
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toBeInTheDocument();
  });

  it('keeps labels in the narrow drawer whatever the column remembers', async () => {
    window.localStorage.setItem(KEY, 'collapsed');
    setViewportWidth(PHONE_WIDTH);
    const { user } = renderApp();
    await screen.findByRole('heading', { name: 'Portfolio', level: 1 });
    await user.click(screen.getByRole('button', { name: 'Menu' }));
    const panel = await screen.findByRole('dialog', { name: 'Navigation' });
    expect(within(panel).getByText('Trade')).not.toHaveClass('sr-only');
    expect(
      within(panel).queryByRole('button', {
        name: /(Collapse|Expand) sidebar/,
      }),
    ).not.toBeInTheDocument();
  });
});

describe('the Account overview group', () => {
  it('starts closed and keeps parent navigation separate from the keyboard toggle', async () => {
    const { user, onSelect } = accountSidebar();
    const account = screen.getByRole('navigation', { name: 'Account' });
    const toggle = within(account).getByRole('button', { name: 'Expand Account overview' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const controlledId = toggle.getAttribute('aria-controls');
    expect(controlledId).toBeTruthy();
    expect(document.getElementById(controlledId!)).toBeInTheDocument();
    for (const child of ACCOUNT_CHILDREN) {
      expect(within(account).queryByRole('button', { name: child.label })).not.toBeInTheDocument();
    }

    await user.click(within(account).getByRole('button', { name: 'Account overview' }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('trader-dashboard');
    expect(within(account).getByRole('button', { name: 'Expand Account overview' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    onSelect.mockClear();
    toggle.focus();

    await user.keyboard('{Enter}');
    const collapse = within(account).getByRole('button', { name: 'Collapse Account overview' });
    expect(collapse).toHaveFocus();
    expect(collapse).toHaveAttribute('aria-expanded', 'true');
    expect(collapse).toHaveAttribute('aria-controls', controlledId);
    for (const child of ACCOUNT_CHILDREN) {
      expect(within(account).getByRole('button', { name: child.label })).toBeVisible();
    }
    expect(onSelect).not.toHaveBeenCalled();

    await user.keyboard(' ');
    expect(within(account).getByRole('button', { name: 'Expand Account overview' })).toHaveFocus();
    expect(within(account).getByRole('button', { name: 'Expand Account overview' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    for (const child of ACCOUNT_CHILDREN) {
      expect(within(account).queryByRole('button', { name: child.label })).not.toBeInTheDocument();
    }
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('opens for a child route while preserving a manual collapse through refreshed items', async () => {
    const { user, navigate, onSelect } = accountSidebar();
    const account = screen.getByRole('navigation', { name: 'Account' });
    expect(within(account).getByRole('button', { name: 'Expand Account overview' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );

    navigate('trader-onboarding');

    expect(within(account).getByRole('button', { name: 'Collapse Account overview' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(within(account).getByRole('button', { name: 'Onboarding' })).toHaveAttribute('aria-current', 'page');
    await user.click(within(account).getByRole('button', { name: 'Collapse Account overview' }));

    navigate('trader-onboarding');

    expect(within(account).getByRole('button', { name: 'Expand Account overview' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(within(account).queryByRole('button', { name: 'Onboarding' })).not.toBeInTheDocument();

    navigate('trader-key-index');

    expect(within(account).getByRole('button', { name: 'Collapse Account overview' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(within(account).getByRole('button', { name: 'Canton key index' })).toHaveAttribute('aria-current', 'page');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('keeps both Account overview controls in the rail and honors the child toggle', async () => {
    const { user, onSelect } = accountSidebar();
    await user.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
    const account = screen.getByRole('navigation', { name: 'Account' });
    const parent = within(account).getByRole('button', { name: 'Account overview' });
    const toggle = within(account).getByRole('button', { name: 'Expand Account overview' });
    expect(within(parent).getByText('Account overview')).toHaveClass('sr-only');
    expect(parent.querySelector('svg')).toBeInTheDocument();
    expect(toggle.querySelector('svg')).toBeInTheDocument();
    for (const child of ACCOUNT_CHILDREN) {
      expect(within(account).queryByRole('button', { name: child.label })).not.toBeInTheDocument();
    }

    await user.click(toggle);
    expect(within(account).getByRole('button', { name: 'Collapse Account overview' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    for (const child of ACCOUNT_CHILDREN) {
      const button = within(account).getByRole('button', { name: child.label });
      expect(button).toBeVisible();
      expect(within(button).getByText(child.label)).toHaveClass('sr-only');
    }
    await user.click(parent);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('trader-dashboard');

    await user.click(within(account).getByRole('button', { name: 'Collapse Account overview' }));
    for (const child of ACCOUNT_CHILDREN) {
      expect(within(account).queryByRole('button', { name: child.label })).not.toBeInTheDocument();
    }
    expect(within(account).getByRole('button', { name: 'Account overview' })).toBeVisible();
    expect(within(account).getByRole('button', { name: 'Expand Account overview' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toBeInTheDocument();
  });
});
