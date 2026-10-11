import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import {
  NotificationProvider,
  useNotificationPublish,
  useNotificationRefresh,
  useNotifications,
} from '../app/notifications';
import { DexProvider, type Session } from '../app/runtime';
import { OperatorSettlement } from '../features/settlement/OperatorSettlement';
import type { DexClient } from '../lib/api/port';
import type { PoolDetail, SettlementPolicy, SettlementRequest } from '../lib/api/types';
import { NotificationBell, NotificationToast } from '../ui/NotificationBell';
import { testClient } from './clients';
import { monitoring, OPERATOR, PAUSED_AT, POLICIES, POOL, POOL_ID, preview, swap } from './venue-fixtures';

const SESSION: Session = {
  mode: 'keycloak',
  current: OPERATOR,
  loading: false,
};
const navigate = vi.fn();
type Parts = Parameters<typeof testClient>[0];

function SettlementShell({ client, visible }: { client: DexClient; visible: boolean }) {
  const [poolId, selectPool] = useState<string>();
  return (
    <DexProvider client={client} session={SESSION}>
      {visible ? <OperatorSettlement poolId={poolId} onSelectPool={selectPool} /> : null}
      <NotificationBell onNavigate={navigate} />
      <NotificationToast onNavigate={navigate} />
    </DexProvider>
  );
}

function shell(client: DexClient, visible = true) {
  return <SettlementShell client={client} visible={visible} />;
}

async function dashboard(parts: Parts = {}) {
  const client = testClient({
    ...parts,
    admin: { listPools: () => Promise.resolve([POOL]), ...parts.admin },
    settlements: {
      policy: (_poolId, type) => Promise.resolve(POLICIES[type]),
      monitoring: () => Promise.resolve(monitoring()),
      requests: () => Promise.resolve([]),
      list: () => Promise.resolve([]),
      history: () => Promise.resolve({ items: [], nextCursor: null }),
      preview: () => Promise.resolve(preview()),
      ...parts.settlements,
    },
  });
  const result = render(shell(client));
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: `View settlement, ${POOL.name}` }));
  await user.click(await screen.findByRole('button', { name: 'Open queue, Swaps' }));
  return { client, result, user };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function expectNoUpdate() {
  expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument();
  expect(screen.getByRole('status', { name: 'Updates' })).toBeEmptyDOMElement();
}

async function saveSettings(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: /^Swaps settings:/ }));
  const size = await screen.findByLabelText('Batch size, exact');
  await user.clear(size);
  await user.type(size, '3');
  await user.click(screen.getByRole('button', { name: 'Save settings' }));
}

async function pauseControl() {
  await screen.findByText('Pool healthy');
  return screen.getByRole('button', { name: 'Pause pool' });
}

describe('confirmed operational notifications', () => {
  it('keeps producer screens stable while notification history and refresh requests change', async () => {
    const rendered = vi.fn();
    function Producer() {
      const publish = useNotificationPublish();
      const refresh = useNotificationRefresh();
      rendered();
      return (
        <>
          <button onClick={() => publish([{ id: 'settings-confirmed', title: 'Settings saved' }])}>
            Publish acknowledgement
          </button>
          <button onClick={refresh}>Refresh events</button>
        </>
      );
    }
    function NotificationState() {
      const { notifications, unread, latest, revision, markAllRead, dismissToast, dismiss } = useNotifications();
      return (
        <>
          <output aria-label="Notification count">{notifications.length}</output>
          <output aria-label="Unread count">{unread}</output>
          <output aria-label="Latest notification">{latest?.title}</output>
          <output aria-label="Refresh revision">{revision}</output>
          <button onClick={markAllRead}>Mark all read</button>
          <button onClick={() => dismissToast()}>Dismiss toast</button>
          <button onClick={() => dismiss('settings-confirmed')}>Dismiss notification</button>
        </>
      );
    }
    render(
      <NotificationProvider>
        <Producer />
        <NotificationState />
      </NotificationProvider>,
    );
    const user = userEvent.setup();
    const initialRenders = rendered.mock.calls.length;

    await user.click(screen.getByRole('button', { name: 'Publish acknowledgement' }));
    expect(screen.getByLabelText('Notification count')).toHaveTextContent('1');
    expect(screen.getByLabelText('Latest notification')).toHaveTextContent('Settings saved');
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    expect(screen.getByLabelText('Unread count')).toHaveTextContent('0');
    await user.click(screen.getByRole('button', { name: 'Dismiss toast' }));
    expect(screen.getByLabelText('Latest notification')).toBeEmptyDOMElement();
    await user.click(screen.getByRole('button', { name: 'Refresh events' }));
    expect(screen.getByLabelText('Refresh revision')).toHaveTextContent('1');
    await user.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(screen.getByLabelText('Notification count')).toHaveTextContent('0');
    expect(rendered).toHaveBeenCalledTimes(initialRenders);
  });

  it('announces a settings save only after the venue answers, with its pool and queue', async () => {
    const answer = deferred<SettlementPolicy>();
    const updatePolicy = vi.fn(() => answer.promise);
    const { user } = await dashboard({ settlements: { updatePolicy } });

    await saveSettings(user);
    expect(updatePolicy).toHaveBeenCalledWith(POOL_ID, 'swap', expect.objectContaining({ batchSize: 3 }));
    expectNoUpdate();

    await act(async () => answer.resolve({ ...POLICIES.swap, batchSize: 3, version: 21 }));

    const update = screen.getByRole('status', { name: 'Updates' });
    expect(update).toHaveTextContent('Settings saved');
    expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Notifications, 1 unread' }));
    const history = screen.getByRole('dialog', { name: 'Notifications' });
    expect(within(history).getByText(`${POOL.name} · Swap queue`)).toBeInTheDocument();
    await user.click(within(history).getByRole('button', { name: 'View: Settings saved' }));
    expect(navigate).toHaveBeenLastCalledWith({ kind: 'settlement', poolId: POOL_ID });
  });

  it('keeps a refused settings save inline without claiming success', async () => {
    const { user } = await dashboard({
      settlements: {
        updatePolicy: () => Promise.reject(new Error('Settings refused')),
      },
    });

    await saveSettings(user);

    expect(await screen.findByText('Settings refused')).toBeInTheDocument();
    expectNoUpdate();
  });

  it('announces each acknowledged defer and resume, including deferring the same request again', async () => {
    const answer = deferred<void>();
    let held = false;
    const requests = (): Promise<SettlementRequest[]> =>
      Promise.resolve([{ type: 'swap', request: swap(), deferred: held }]);
    const setDeferred = vi.fn(async (_poolId, _request, next: boolean) => {
      if (setDeferred.mock.calls.length === 1) await answer.promise;
      held = next;
    });
    const { user } = await dashboard({
      settlements: { requests, setDeferred },
    });

    await user.click(
      (
        await screen.findAllByRole('button', {
          name: 'Defer request swap-0001',
        })
      )[0]!,
    );
    expectNoUpdate();
    await act(async () => answer.resolve());
    expect(screen.getByRole('status', { name: 'Updates' })).toHaveTextContent('Request deferred');
    await user.click(
      await screen.findByRole('button', {
        name: 'Return to queue: request swap-0001',
      }),
    );
    expect(screen.getByRole('status', { name: 'Updates' })).toHaveTextContent('Request resumed');
    await user.click(
      (
        await screen.findAllByRole('button', {
          name: 'Defer request swap-0001',
        })
      )[0]!,
    );

    await user.click(screen.getByRole('button', { name: 'Notifications, 3 unread' }));
    const history = screen.getByRole('dialog', { name: 'Notifications' });
    expect(within(history).getAllByText('Request deferred')).toHaveLength(2);
    expect(within(history).getByText('Request resumed')).toBeInTheDocument();
    expect(within(history).getAllByText(`${POOL.name} · Swap queue`)).toHaveLength(3);
  });

  it('announces a pause and resume from the committed pool state', async () => {
    const answer = deferred<PoolDetail>();
    const setPoolPaused = vi.fn(async (_poolId: string, paused: boolean) =>
      paused ? answer.promise : { ...POOL, paused: false, pausedAt: null },
    );
    const { user } = await dashboard({ admin: { setPoolPaused } });

    await user.click(await pauseControl());
    expect(setPoolPaused).toHaveBeenCalledWith(POOL_ID, true);
    expectNoUpdate();
    await act(async () => answer.resolve({ ...POOL, paused: true, pausedAt: PAUSED_AT }));
    expect(screen.getByRole('status', { name: 'Updates' })).toHaveTextContent('Pool paused');
    await user.click(await screen.findByRole('button', { name: 'Resume pool' }));
    expect(screen.getByRole('status', { name: 'Updates' })).toHaveTextContent('Pool resumed');
    expect(screen.getByRole('button', { name: 'Notifications, 2 unread' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Notifications, 2 unread' }));
    expect(within(screen.getByRole('dialog', { name: 'Notifications' })).getAllByText(POOL.name)).toHaveLength(2);
  });

  it.each(['hold', 'pause'] as const)('leaves a refused %s change inline without success news', async (kind) => {
    const refusal = new Error('Change refused');
    const setPoolPaused = vi.fn(() => Promise.reject(refusal));
    const { user } = await dashboard({
      admin: { setPoolPaused },
      settlements: {
        requests: () => Promise.resolve([{ type: 'swap', request: swap(), deferred: false }]),
        setDeferred: () => Promise.reject(refusal),
      },
    });

    const action =
      kind === 'pause'
        ? await pauseControl()
        : (
            await screen.findAllByRole('button', {
              name: 'Defer request swap-0001',
            })
          )[0]!;
    await user.click(action);
    if (kind === 'pause') expect(setPoolPaused).toHaveBeenCalledWith(POOL_ID, true);

    expect(await screen.findByText('Change refused')).toBeInTheDocument();
    expectNoUpdate();
  });

  it.each(['settings', 'hold', 'pause'] as const)(
    'keeps a confirmed %s update after its screen was left',
    async (kind) => {
      const answer = deferred<void>();
      const acknowledged = vi.fn(async () => answer.promise);
      const { client, result, user } = await dashboard({
        admin: {
          setPoolPaused: async () => {
            await acknowledged();
            return { ...POOL, paused: true, pausedAt: PAUSED_AT };
          },
        },
        settlements: {
          requests: () => Promise.resolve([{ type: 'swap', request: swap(), deferred: false }]),
          setDeferred: acknowledged,
          updatePolicy: async () => {
            await acknowledged();
            return { ...POLICIES.swap, batchSize: 3, version: 21 };
          },
        },
      });

      if (kind === 'settings') await saveSettings(user);
      else if (kind === 'pause') await user.click(await pauseControl());
      else
        await user.click(
          (
            await screen.findAllByRole('button', {
              name: 'Defer request swap-0001',
            })
          )[0]!,
        );
      expect(acknowledged).toHaveBeenCalledOnce();

      // Keep the notification center mounted, as navigation does, while its action screen leaves.
      result.rerender(shell(client, false));
      await act(async () => answer.resolve());

      await waitFor(() => expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeInTheDocument());
      const title = kind === 'settings' ? 'Settings saved' : kind === 'hold' ? 'Request deferred' : 'Pool paused';
      expect(screen.getByRole('status', { name: 'Updates' })).toHaveTextContent(title);
    },
  );

  it('drops an old client acknowledgement for the same account and accepts the replacement client’s action', async () => {
    const oldAnswer = deferred<SettlementPolicy>();
    const updateOld = vi.fn(() => oldAnswer.promise);
    const { client, result, user } = await dashboard({
      settlements: { updatePolicy: updateOld },
    });
    await saveSettings(user);
    expect(updateOld).toHaveBeenCalledOnce();
    expectNoUpdate();

    const confirmed = { ...POLICIES.swap, batchSize: 3, version: 21 };
    const updateNew = vi.fn(() => Promise.resolve(confirmed));
    const replacement: DexClient = {
      ...client,
      admin: {
        ...client.admin,
        settlements: { ...client.admin.settlements, updatePolicy: updateNew },
      },
    };
    // Keep the same signed-in account; only its bound client changes.
    result.rerender(shell(replacement));
    await act(async () => oldAnswer.resolve(confirmed));
    expectNoUpdate();

    await saveSettings(user);

    expect(updateOld).toHaveBeenCalledOnce();
    expect(updateNew).toHaveBeenCalledWith(POOL_ID, 'swap', expect.objectContaining({ batchSize: 3 }));
    expect(screen.getByRole('status', { name: 'Updates' })).toHaveTextContent('Settings saved');
    expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeInTheDocument();
  });
});
