import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { it, expect, vi } from 'vitest';
import { NotificationEvents } from '../app/NotificationEvents';
import { useNotifications } from '../app/notifications';
import { DexProvider } from '../app/runtime';
import { NotificationBell } from '../ui/NotificationBell';
import { keycloakSession, testClient } from './clients';
import { onboarded, OPERATOR } from './venue-fixtures';

function Refresh() {
  const { refresh } = useNotifications();
  return <button onClick={refresh}>Refresh requests</button>;
}

it('counts pending operator reviews in the bell and keeps them read after refreshing the queue', async () => {
  const requests = [
    onboarded({ id: 'waiting-party', review: null, party: null, status: 'AWAITING_REVIEW_AND_PARTY' }),
    onboarded({ id: 'waiting-review', review: null, status: 'AWAITING_REVIEW' }),
    onboarded({ id: 'already-approved' }),
  ];
  const listOnboardings = vi.fn(() => Promise.resolve([...requests]));
  const navigate = vi.fn();
  render(
    <DexProvider client={testClient({ admin: { listOnboardings } })} session={keycloakSession(OPERATOR)}>
      <NotificationEvents
        sections={['operator-onboardings']}
        governance={{
          data: { activeOperator: OPERATOR.partyId!, operating: true, candidates: [], traders: [], pools: [] },
          loading: false,
          error: undefined,
          reload: () => {},
        }}
      />
      <NotificationBell onNavigate={navigate} />
      <Refresh />
    </DexProvider>,
  );
  const user = userEvent.setup();
  const bell = await screen.findByRole('button', { name: 'Notifications, 2 unread' });
  expect(within(bell).getByText('2')).toBeVisible();
  await user.click(bell);
  let panel = screen.getByRole('dialog', { name: 'Notifications' });
  expect(within(panel).getAllByRole('listitem')).toHaveLength(2);
  expect(within(panel).queryByText('Application approved')).not.toBeInTheDocument();

  await user.click(within(panel).getAllByRole('button', { name: 'Mark read: New onboarding application' })[0]!);
  expect(within(screen.getByRole('button', { name: 'Notifications, 1 unread' })).getByText('1')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Refresh requests' }));
  await waitFor(() => expect(listOnboardings).toHaveBeenCalledTimes(2));
  await user.click(screen.getByRole('button', { name: 'Notifications, 1 unread' }));
  panel = screen.getByRole('dialog', { name: 'Notifications' });
  expect(within(panel).getAllByRole('listitem')).toHaveLength(2);

  await user.click(within(panel).getByRole('button', { name: 'Mark read: New onboarding application' }));
  expect(screen.getByRole('button', { name: 'Notifications' })).not.toHaveTextContent(/\d/);
  await user.click(within(panel).getAllByRole('button', { name: 'View: New onboarding application' })[0]!);
  expect(navigate).toHaveBeenCalledExactlyOnceWith('operator-onboardings');
  expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
});
