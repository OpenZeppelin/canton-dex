import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef, StrictMode, useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NotificationProvider,
  useNotifications,
  type NotificationDestination,
  type NotificationInput,
} from '../app/notifications';
import { NotificationBell, NotificationToast } from '../ui/NotificationBell';

const CONTRACT_ID = '00a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071829';
const APPROVED: NotificationInput = {
  id: 'onboarding:approved',
  title: 'Application approved',
  tone: 'success',
  destination: 'trader-onboarding',
};
const ATTESTED: NotificationInput = {
  id: 'onboarding:attested',
  title: 'KYC attestation confirmed',
  tone: 'success',
  destination: 'trader-onboarding',
  contract: { label: 'Attestation contract', value: CONTRACT_ID },
};
const COMPLETED: NotificationInput = {
  id: 'onboarding:completed',
  title: 'Onboarding completed',
  tone: 'success',
  destination: 'trader-onboarding',
};
const SETTLED_SWAP: NotificationInput = {
  id: 'activity:swap:older-swap:SETTLED',
  title: 'Swap settled',
  tone: 'success',
  destination: { kind: 'request', type: 'swap', requestId: 'older-swap', poolId: 'pool-btc-usdc' },
};

function Publisher({ notices }: { notices: readonly NotificationInput[] }) {
  const { publish } = useNotifications();
  useEffect(() => publish(notices), [notices, publish]);
  return null;
}

function center(
  notices: readonly NotificationInput[],
  onNavigate = vi.fn(),
  scope = 'trader',
  canNavigate?: (destination: NotificationDestination) => boolean,
) {
  const triggerRef = createRef<HTMLButtonElement>();
  return (
    <NotificationProvider key={scope}>
      <Publisher notices={notices} />
      <NotificationBell onNavigate={onNavigate} triggerRef={triggerRef} canNavigate={canNavigate} />
      <NotificationToast onNavigate={onNavigate} triggerRef={triggerRef} canNavigate={canNavigate} />
    </NotificationProvider>
  );
}

async function openCenter(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: /^Notifications/ }));
  return screen.getByRole('dialog', { name: 'Notifications' });
}

async function activateWithKeyboard(user: ReturnType<typeof userEvent.setup>, button: HTMLElement) {
  button.focus();
  await user.keyboard('{Enter}');
}

function expectEmptyHistory(panel: HTMLElement) {
  expect(within(panel).getByText('No notifications yet')).toBeInTheDocument();
  expect(within(panel).queryByRole('group', { name: 'Notification filter' })).not.toBeInTheDocument();
  expect(within(panel).queryByText(/^\d+ unread$/)).not.toBeInTheDocument();
  expect(within(panel).queryByRole('button', { name: 'Mark all read' })).not.toBeInTheDocument();
  expect(within(panel).queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();
}

afterEach(() => vi.useRealTimers());

describe('the notification center', () => {
  it('preserves newest-first batch order and its latest toast under StrictMode', async () => {
    render(<StrictMode>{center([APPROVED, ATTESTED, COMPLETED])}</StrictMode>);
    const toast = screen.getByRole('status', { name: 'Updates' });
    expect(within(toast).getByText(COMPLETED.title)).toBeInTheDocument();
    expect(within(toast).getByText('2 more in Notifications')).toBeInTheDocument();

    const panel = await openCenter(userEvent.setup());
    const rows = within(panel).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    for (const [index, notice] of [COMPLETED, ATTESTED, APPROVED].entries()) {
      expect(rows[index]).toHaveTextContent(notice.title);
    }
  });

  it('keeps news unread when opened, with newest first and one toast', async () => {
    render(center([APPROVED, ATTESTED]));
    const user = userEvent.setup();

    const bell = screen.getByRole('button', { name: 'Notifications, 2 unread' });
    expect(within(bell).getByText('2')).toBeVisible();
    const toast = screen.getByRole('status', { name: 'Updates' });
    expect(within(toast).getByText(ATTESTED.title)).toBeInTheDocument();
    expect(within(toast).queryByText(APPROVED.title)).not.toBeInTheDocument();
    expect(within(toast).getByText('1 more in Notifications')).toBeInTheDocument();

    const panel = await openCenter(user);
    const rows = within(panel).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(ATTESTED.title);
    expect(rows[1]).toHaveTextContent(APPROVED.title);
    expect(screen.getByRole('button', { name: 'Notifications, 2 unread' })).toBeInTheDocument();
    expect(panel).not.toHaveAttribute('aria-live');
    expect(within(panel).queryByText(/Current session/)).not.toBeInTheDocument();
  });

  it('filters unread news and lets the reader mark it read individually or together', async () => {
    render(center([APPROVED, ATTESTED]));
    const user = userEvent.setup();
    const panel = await openCenter(user);

    await user.click(within(panel).getByRole('button', { name: `Mark read: ${APPROVED.title}` }));
    expect(within(screen.getByRole('button', { name: 'Notifications, 1 unread' })).getByText('1')).toBeVisible();
    await user.click(within(panel).getByRole('button', { name: 'Unread' }));
    expect(within(panel).getByRole('button', { name: 'Unread' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(panel).queryByText(APPROVED.title)).not.toBeInTheDocument();
    expect(within(panel).getByText(ATTESTED.title)).toBeInTheDocument();

    await user.click(within(panel).getByRole('button', { name: 'Mark all read' }));
    expect(within(panel).getByText('No unread notifications')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Notifications' })).not.toHaveTextContent(/\d/);
    await user.click(within(panel).getByRole('button', { name: 'All' }));
    expect(within(panel).getAllByRole('listitem')).toHaveLength(2);
    expect(within(panel).getByRole('button', { name: 'Mark all read' })).toBeDisabled();
  });

  it('opens the relevant section, marks the notification read and closes the center', async () => {
    const navigate = vi.fn();
    render(center([SETTLED_SWAP], navigate));
    const user = userEvent.setup();
    const panel = await openCenter(user);

    await user.click(within(panel).getByRole('button', { name: `View: ${SETTLED_SWAP.title}` }));

    expect(navigate).toHaveBeenCalledExactlyOnceWith(SETTLED_SWAP.destination);
    expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Updates' })).toBeEmptyDOMElement();
    const reopened = await openCenter(user);
    expect(within(reopened).getByText(SETTLED_SWAP.title)).toBeInTheDocument();
    expect(
      within(reopened).queryByRole('button', { name: `Mark read: ${SETTLED_SWAP.title}` }),
    ).not.toBeInTheDocument();
  });

  it('keeps exact contract identifiers behind Details, with a working copy action', async () => {
    render(center([ATTESTED]));
    const user = userEvent.setup();
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const panel = await openCenter(user);

    expect(screen.queryByText(CONTRACT_ID)).not.toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Details' }));
    expect(within(panel).getByText(CONTRACT_ID)).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Copy' }));
    expect(copy).toHaveBeenCalledExactlyOnceWith(CONTRACT_ID);
    expect(within(panel).getByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('dismisses and clears history without repeating the same polled events', async () => {
    const result = render(center([APPROVED, ATTESTED]));
    const user = userEvent.setup();
    let panel = await openCenter(user);

    await user.click(within(panel).getByRole('button', { name: `Dismiss: ${ATTESTED.title}` }));
    expect(within(panel).queryByText(ATTESTED.title)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeInTheDocument();
    result.rerender(center([{ ...APPROVED }, { ...ATTESTED }]));
    expect(within(panel).getAllByRole('listitem')).toHaveLength(1);

    await user.click(within(panel).getByRole('button', { name: 'Clear' }));
    expectEmptyHistory(panel);
    expect(screen.getByRole('status', { name: 'Updates' })).toBeEmptyDOMElement();
    result.rerender(center([{ ...APPROVED }, { ...ATTESTED }]));
    expect(within(panel).queryByRole('listitem')).not.toBeInTheDocument();

    // A new identity gets its own history and its own event deduplication.
    result.rerender(center([ATTESTED], vi.fn(), 'other-trader'));
    panel = await openCenter(user);
    expect(within(panel).getAllByRole('listitem')).toHaveLength(1);
    expect(within(panel).getByText(ATTESTED.title)).toBeInTheDocument();
    expect(within(panel).queryByText(APPROVED.title)).not.toBeInTheDocument();
  });

  it('keeps history after section access changes without offering an unavailable destination', async () => {
    const navigate = vi.fn();
    render(
      <NotificationProvider>
        <Publisher notices={[APPROVED]} />
        <NotificationBell onNavigate={navigate} canNavigate={() => false} />
        <NotificationToast onNavigate={navigate} canNavigate={() => false} />
      </NotificationProvider>,
    );
    const user = userEvent.setup();
    expect(
      within(screen.getByRole('status', { name: 'Updates' })).queryByRole('button', { name: /^View:/ }),
    ).not.toBeInTheDocument();

    const panel = await openCenter(user);
    expect(within(panel).getByText(APPROVED.title)).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: /^View:/ })).not.toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('restores focus to the desktop bell when Escape closes its popover', async () => {
    render(center([APPROVED]));
    const user = userEvent.setup();
    const panel = await openCenter(user);

    expect(panel).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows an empty center without filters, an unread counter or unavailable actions', async () => {
    render(center([]));
    const panel = await openCenter(userEvent.setup());

    expectEmptyHistory(panel);
  });

  it('keeps keyboard focus on the next or previous row after dismissal, then the heading', async () => {
    render(center([APPROVED, ATTESTED, COMPLETED]));
    const user = userEvent.setup();
    const panel = await openCenter(user);
    const dismissButton = (title: string) => within(panel).getByRole('button', { name: `Dismiss: ${title}` });

    await activateWithKeyboard(user, dismissButton(COMPLETED.title));
    expect(dismissButton(ATTESTED.title)).toHaveFocus();
    await activateWithKeyboard(user, dismissButton(APPROVED.title));
    expect(dismissButton(ATTESTED.title)).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(within(panel).getByRole('heading', { name: 'Notifications' })).toHaveFocus();
    expectEmptyHistory(panel);
    expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
  });

  it('moves focus to the heading after marking a notification read in All', async () => {
    render(center([APPROVED, ATTESTED]));
    const user = userEvent.setup();
    const panel = await openCenter(user);

    await activateWithKeyboard(user, within(panel).getByRole('button', { name: `Mark read: ${ATTESTED.title}` }));

    expect(within(panel).getByRole('heading', { name: 'Notifications' })).toHaveFocus();
    expect(within(panel).getByText(ATTESTED.title)).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: `Mark read: ${ATTESTED.title}` })).not.toBeInTheDocument();
  });

  it('moves focus to the heading as marking unread notifications read removes their rows', async () => {
    render(center([APPROVED, ATTESTED, COMPLETED]));
    const user = userEvent.setup();
    const panel = await openCenter(user);
    await user.click(within(panel).getByRole('button', { name: 'Unread' }));
    const markReadButton = (title: string) => within(panel).getByRole('button', { name: `Mark read: ${title}` });

    await activateWithKeyboard(user, markReadButton(COMPLETED.title));
    expect(within(panel).getByRole('heading', { name: 'Notifications' })).toHaveFocus();
    await activateWithKeyboard(user, markReadButton(APPROVED.title));
    expect(within(panel).getByRole('heading', { name: 'Notifications' })).toHaveFocus();
    await activateWithKeyboard(user, markReadButton(ATTESTED.title));
    expect(within(panel).getByRole('heading', { name: 'Notifications' })).toHaveFocus();
    expect(within(panel).getByText('No unread notifications')).toBeInTheDocument();
  });

  it('moves focus from the disabled Mark all read action to the heading in All', async () => {
    render(center([APPROVED, ATTESTED]));
    const user = userEvent.setup();
    const panel = await openCenter(user);

    await activateWithKeyboard(user, within(panel).getByRole('button', { name: 'Mark all read' }));

    expect(within(panel).getByRole('button', { name: 'Mark all read' })).toBeDisabled();
    expect(within(panel).getByRole('heading', { name: 'Notifications' })).toHaveFocus();
    expect(within(panel).getAllByRole('listitem')).toHaveLength(2);
  });

  it('moves focus to the heading when Mark all read empties the Unread filter', async () => {
    render(center([APPROVED, ATTESTED]));
    const user = userEvent.setup();
    const panel = await openCenter(user);
    await user.click(within(panel).getByRole('button', { name: 'Unread' }));

    await activateWithKeyboard(user, within(panel).getByRole('button', { name: 'Mark all read' }));

    expect(within(panel).getByRole('heading', { name: 'Notifications' })).toHaveFocus();
    expect(within(panel).getByText('No unread notifications')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Mark all read' })).toBeDisabled();
  });

  it.each(['one', 'all'] as const)(
    'does not dismiss history when Enter is repeated after marking %s read',
    async (selection) => {
      render(center([APPROVED, ATTESTED]));
      const user = userEvent.setup();
      const panel = await openCenter(user);
      const action = selection === 'one' ? `Mark read: ${ATTESTED.title}` : 'Mark all read';

      await activateWithKeyboard(user, within(panel).getByRole('button', { name: action }));
      await user.keyboard('{Enter}{Enter}');

      expect(within(panel).getByRole('heading', { name: 'Notifications' })).toHaveFocus();
      expect(within(panel).getAllByRole('listitem')).toHaveLength(2);
      expect(within(panel).getByText(APPROVED.title)).toBeInTheDocument();
      expect(within(panel).getByText(ATTESTED.title)).toBeInTheDocument();
    },
  );

  it('keeps keyboard focus inside the center after Clear and resets its filter for new notifications', async () => {
    const result = render(center([APPROVED, ATTESTED]));
    const user = userEvent.setup();
    const panel = await openCenter(user);
    await user.click(within(panel).getByRole('button', { name: 'Unread' }));

    await activateWithKeyboard(user, within(panel).getByRole('button', { name: 'Clear' }));

    expect(within(panel).getByRole('heading', { name: 'Notifications' })).toHaveFocus();
    expectEmptyHistory(panel);
    expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
    result.rerender(center([COMPLETED]));
    expect(within(panel).getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(panel).getByText(COMPLETED.title)).toBeInTheDocument();
  });

  it('keeps only the fifty most recent notifications when history fills', async () => {
    const notices = Array.from({ length: 55 }, (_, index): NotificationInput => ({
      id: `event-${index}`,
      title: `Event ${index}`,
    }));
    render(center(notices));
    const user = userEvent.setup();
    const panel = await openCenter(user);

    expect(screen.getByRole('button', { name: 'Notifications, 50 unread' })).toBeInTheDocument();
    expect(within(panel).getAllByRole('listitem')).toHaveLength(50);
    expect(within(panel).getByText('Event 54')).toBeInTheDocument();
    expect(within(panel).getByText('Event 5')).toBeInTheDocument();
    expect(within(panel).queryByText('Event 4')).not.toBeInTheDocument();
    expect(within(panel).queryByText('Event 0')).not.toBeInTheDocument();
  });

  it.each(['history trimming', 'section access changes'] as const)(
    'returns focus to the heading when %s removes the focused control',
    async (change) => {
      const result = render(center([APPROVED]));
      const panel = await openCenter(userEvent.setup());
      const focused = within(panel).getByRole('button', {
        name: change === 'history trimming' ? `Dismiss: ${APPROVED.title}` : `View: ${APPROVED.title}`,
      });
      await act(async () => focused.focus());

      if (change === 'history trimming') {
        const notices = Array.from({ length: 50 }, (_, index): NotificationInput => ({
          id: `new-event-${index}`,
          title: `New event ${index}`,
        }));
        result.rerender(center(notices));
      } else {
        result.rerender(center([APPROVED], vi.fn(), 'trader', () => false));
      }

      expect(focused).not.toBeInTheDocument();
      expect(within(panel).getByRole('heading', { name: 'Notifications' })).toHaveFocus();
      expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
    },
  );
});

describe('the compact notification toast', () => {
  it('releases a focused toast and restores the bell when its destination becomes unavailable', async () => {
    vi.useFakeTimers();
    const navigate = vi.fn();
    const result = render(center([APPROVED], navigate));
    const toast = screen.getByRole('status', { name: 'Updates' });
    const focused = within(toast).getByRole('button', { name: `View: ${APPROVED.title}` });
    await act(async () => focused.focus());
    result.rerender(center([ATTESTED], navigate));
    expect(focused).toHaveFocus();

    result.rerender(center([ATTESTED], navigate, 'trader', () => false));

    expect(focused).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Notifications/ })).toHaveFocus();
    expect(within(toast).getByText(ATTESTED.title)).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(7_000));
    expect(toast).toBeEmptyDOMElement();
    expect(screen.getByRole('button', { name: 'Notifications, 2 unread' })).toHaveFocus();
  });

  it('keeps focus outside the toast after the reader leaves it and section access changes', async () => {
    const content = (available: boolean) => (
      <>
        <input aria-label="Outside the toast" />
        {center([APPROVED], vi.fn(), 'trader', () => available)}
      </>
    );
    const result = render(content(true));
    const toast = screen.getByRole('status', { name: 'Updates' });
    await act(async () =>
      within(toast)
        .getByRole('button', { name: `View: ${APPROVED.title}` })
        .focus(),
    );
    const outside = screen.getByRole('textbox', { name: 'Outside the toast' });
    await act(async () => outside.focus());

    result.rerender(content(false));

    expect(outside).toHaveFocus();
    expect(within(toast).queryByRole('button', { name: /^View:/ })).not.toBeInTheDocument();
  });

  it('counts unread history consistently before and after keyboard focus', async () => {
    const result = render(center([APPROVED]));
    result.rerender(center([ATTESTED]));
    const toast = screen.getByRole('status', { name: 'Updates' });
    const countBeforeFocus = within(toast).queryByText(/more in Notifications/)?.textContent;

    await act(async () =>
      within(toast)
        .getByRole('button', { name: `View: ${ATTESTED.title}` })
        .focus(),
    );

    expect(within(toast).queryByText(/more in Notifications/)?.textContent).toBe(countBeforeFocus);
    expect(within(toast).getByText('1 more in Notifications')).toBeInTheDocument();
    await act(async () => screen.getByRole('button', { name: /^Notifications/ }).focus());
    expect(within(toast).getByText('1 more in Notifications')).toBeInTheDocument();

    const user = userEvent.setup();
    const panel = await openCenter(user);
    await user.click(within(panel).getByRole('button', { name: `Mark read: ${APPROVED.title}` }));
    expect(within(toast).queryByText(/more in Notifications/)).not.toBeInTheDocument();
  });

  it.each(['dismiss', 'view'] as const)(
    'keeps its focused %s control stable across expiry and new arrivals, then restores bell focus',
    async (action) => {
      vi.useFakeTimers();
      const navigate = vi.fn();
      const result = render(center([APPROVED], navigate));
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const toast = screen.getByRole('status', { name: 'Updates' });
      const control = within(toast).getByRole('button', {
        name: action === 'view' ? `View: ${APPROVED.title}` : `Dismiss notification: ${APPROVED.title}`,
      });
      await act(async () => control.focus());
      await act(async () => vi.advanceTimersByTime(7_000));
      expect(control).toHaveFocus();

      result.rerender(center([{ ...ATTESTED, destination: 'trader-liquidity' }], navigate));
      await act(async () => vi.advanceTimersByTime(14_000));
      expect(control).toHaveFocus();
      expect(toast).toContainElement(control);
      expect(within(toast).getByText('1 more in Notifications')).toBeInTheDocument();
      expect(within(toast).queryByText(ATTESTED.title)).not.toBeInTheDocument();

      await act(async () => {
        const activation = user.keyboard('{Enter}');
        await vi.advanceTimersByTimeAsync(0);
        await activation;
      });
      expect(screen.getByRole('button', { name: /^Notifications/ })).toHaveFocus();
      if (action === 'view') expect(navigate).toHaveBeenCalledExactlyOnceWith('trader-onboarding');
      else expect(navigate).not.toHaveBeenCalled();
      expect(within(toast).getByText(ATTESTED.title)).toBeInTheDocument();
      await act(async () => vi.advanceTimersByTime(6_999));
      expect(within(toast).getByText(ATTESTED.title)).toBeInTheDocument();
      await act(async () => vi.advanceTimersByTime(1));
      expect(toast).toBeEmptyDOMElement();
      expect(screen.getByRole('button', { name: /^Notifications/ })).toHaveFocus();
    },
  );

  it('expires after seven seconds while retaining unread history', async () => {
    vi.useFakeTimers();
    render(center([APPROVED]));
    const toast = screen.getByRole('status', { name: 'Updates' });
    expect(toast).toHaveAttribute('aria-live', 'polite');
    expect(within(toast).getByText(APPROVED.title)).toBeInTheDocument();

    await act(async () => vi.advanceTimersByTime(7_000));

    expect(toast).toBeEmptyDOMElement();
    expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeInTheDocument();
    vi.useRealTimers();
    const panel = await openCenter(userEvent.setup());
    expect(within(panel).getByText(APPROVED.title)).toBeInTheDocument();
  });

  it('dismisses only the toast, and offers direct navigation for the next event', async () => {
    const navigate = vi.fn();
    const result = render(center([APPROVED], navigate));
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: `Dismiss notification: ${APPROVED.title}` }));
    expect(screen.getByRole('status', { name: 'Updates' })).toBeEmptyDOMElement();
    expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeInTheDocument();
    result.rerender(center([SETTLED_SWAP], navigate));
    const toast = screen.getByRole('status', { name: 'Updates' });
    expect(within(toast).queryByText(CONTRACT_ID)).not.toBeInTheDocument();
    await user.click(within(toast).getByRole('button', { name: `View: ${SETTLED_SWAP.title}` }));

    expect(navigate).toHaveBeenCalledExactlyOnceWith(SETTLED_SWAP.destination);
    expect(toast).toBeEmptyDOMElement();
    expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeInTheDocument();
  });
});
