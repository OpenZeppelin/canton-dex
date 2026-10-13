import { BACKGROUND_POLL_MS } from '../app/polling';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaggedRequest } from '@canton-dex/client';
import {
  activityNotificationsBetween,
  faucetNotificationsBetween,
  loadActivityUpdates,
  NotificationEvents,
  poolAccessNotificationsBetween,
  poolNotificationsBetween,
  settlementNotificationsBetween,
  successionNotificationsBetween,
} from '../app/NotificationEvents';
import { useNotifications } from '../app/notifications';
import { DexProvider } from '../app/runtime';
import type { AsyncResult } from '../app/useAsync';
import type { Section } from '../app/workspaceLocation';
import type { DemoApi } from '../lib/api/demo';
import type { DexClient } from '../lib/api/port';
import {
  DomainError,
  type FaucetResult,
  type GovernancePool,
  type GovernanceStatus,
  type Onboarding,
  type PoolAccessRequest,
  type PoolAccessStatus,
  type PoolProposalRecord,
  type Profile,
} from '../lib/api/types';
import { testClient } from './clients';
import {
  deposit,
  FAUCET_AVAILABLE,
  onboarded,
  OPERATOR,
  POOL,
  POOL_ID,
  POOL_SUMMARY,
  settlement,
  swap,
  TRADER,
  withdrawal,
} from './venue-fixtures';

const AVAILABLE = FAUCET_AVAILABLE;
const GOVERNANCE: GovernanceStatus = {
  activeOperator: 'operator::1220op',
  operating: false,
  candidates: [],
  traders: [],
  pools: [],
};
const DVV: Profile = { accountId: 'acc-dvv', displayName: 'DVV', role: 'DVV', partyId: POOL.settings.dvv };
const DEMO = {} as DemoApi;

function governance(data = GOVERNANCE): AsyncResult<GovernanceStatus> {
  return { data, loading: false, error: undefined, reload: () => {} };
}

function proposal(overrides: Partial<PoolProposalRecord> = {}): PoolProposalRecord {
  return {
    proposalId: 'proposal-1',
    name: POOL.name,
    settings: POOL.settings,
    status: 'PENDING',
    decisionPending: false,
    proposedBy: GOVERNANCE.activeOperator,
    createdAt: '2026-10-06T12:00:00Z',
    updatedAt: '2026-10-06T12:00:00Z',
    proposalCid: '00proposal',
    factoryId: '00factory',
    poolId: null,
    updateId: null,
    error: null,
    ...overrides,
  };
}

function succession(overrides: Partial<GovernancePool> = {}): GovernancePool {
  return {
    poolId: POOL.poolId,
    name: POOL.name,
    currentOperator: GOVERNANCE.activeOperator,
    paused: true,
    operatorChangePending: false,
    operatorReady: true,
    delegated: false,
    lastDecision: null,
    proposal: { proposalId: 'succession-1', previousOperator: GOVERNANCE.activeOperator, successor: 'next::1220next' },
    ...overrides,
  };
}

function Notifications() {
  const { notifications, latest, refresh, unread, markAllRead } = useNotifications();
  return (
    <>
      <button onClick={refresh}>Refresh observations</button>
      <button onClick={markAllRead}>Read all observations</button>
      <output aria-label="Unread notifications">{unread}</output>
      <output aria-label="Latest notification" data-id={latest?.id}>
        {latest?.title}
      </output>
      <ul>
        {notifications.map((notice) => (
          <li
            key={notice.id}
            data-id={notice.id}
            data-tone={notice.tone}
            data-read={notice.read}
            data-destination={typeof notice.destination === 'string' ? notice.destination : undefined}
          >
            {notice.title}
          </li>
        ))}
      </ul>
    </>
  );
}

function show(
  client: DexClient,
  profile = TRADER,
  options: {
    operating?: boolean;
    demo?: DemoApi | null;
    status?: AsyncResult<GovernanceStatus>;
    observing?: boolean;
    sections?: readonly Section[];
  } = {},
) {
  const governanceSections = ['active-pools'] as const;
  let sections: readonly Section[] = [];
  if (profile.role === 'TRADER') sections = ['trader-onboarding', 'trader-swap', 'trader-liquidity', 'trader-faucet'];
  if (profile.role === 'DVV') sections = ['new-pool-proposals', ...governanceSections];
  if (profile.role === 'OPERATOR' && (options.operating || options.demo)) {
    sections = ['operator-onboardings', 'operator-pools', 'operator-settlement'];
  }
  return (
    <DexProvider
      client={client}
      session={{ mode: options.demo ? 'demo' : 'keycloak', current: profile, loading: false }}
      demo={options.demo}
    >
      {options.observing !== false ? (
        <NotificationEvents sections={options.sections ?? sections} governance={options.status ?? governance()} />
      ) : null}
      <Notifications />
    </DexProvider>
  );
}

function titles() {
  return screen.queryAllByRole('listitem').map((item) => item.textContent);
}
async function flush() {
  await act(async () => {});
}
async function refresh() {
  fireEvent.click(screen.getByRole('button', { name: 'Refresh observations' }));
  await flush();
}
async function poll(milliseconds = BACKGROUND_POLL_MS) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('background notification observations', () => {
  it('announces pending applications on entry without reviving completed or rejected applications', async () => {
    vi.useFakeTimers();
    const waitingForParty = onboarded({
      id: 'waiting-party',
      review: null,
      party: null,
      status: 'AWAITING_REVIEW_AND_PARTY',
      ledgerSteps: [],
    });
    const waitingForReview = onboarded({ id: 'waiting-review', review: null, status: 'AWAITING_REVIEW' });
    let queue = [
      waitingForParty,
      waitingForReview,
      onboarded(),
      onboarded({ id: 'rejected', status: 'REJECTED', review: { ...onboarded().review!, decision: 'REJECTED' } }),
    ];
    const listOnboardings = vi.fn(() => Promise.resolve(queue));
    const client = testClient({ admin: { listOnboardings } });
    const view = render(show(client, OPERATOR, { sections: ['operator-onboardings'] }));
    await flush();
    expect(titles()).toEqual(['New onboarding application', 'New onboarding application']);
    expect(screen.getByLabelText('Unread notifications')).toHaveTextContent('2');
    expect(screen.getAllByRole('listitem').every((item) => item.dataset.destination === 'operator-onboardings')).toBe(
      true,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Read all observations' }));
    queue = queue.map((item) => ({ ...item }));
    await refresh();
    await poll();
    view.rerender(show(client, OPERATOR, { observing: false }));
    view.rerender(show(client, OPERATOR, { sections: ['operator-onboardings'] }));
    await flush();
    expect(titles()).toHaveLength(2);
    expect(screen.getByLabelText('Unread notifications')).toHaveTextContent('0');
    expect(screen.getAllByRole('listitem').every((item) => item.dataset.read === 'true')).toBe(true);

    queue = [onboarded({ id: 'new-application', review: null }), ...queue];
    await poll();
    expect(titles()).toHaveLength(3);
    expect(screen.getByLabelText('Unread notifications')).toHaveTextContent('1');
  });

  it('retries an unavailable onboarding queue before announcing existing pending reviews once', async () => {
    vi.useFakeTimers();
    const listOnboardings = vi
      .fn<DexClient['admin']['listOnboardings']>()
      .mockRejectedValueOnce(new Error('Queue unavailable'))
      .mockResolvedValue([onboarded({ review: null, status: 'AWAITING_REVIEW' })]);
    render(show(testClient({ admin: { listOnboardings } }), OPERATOR, { sections: ['operator-onboardings'] }));
    await flush();
    expect(titles()).toEqual([]);
    await poll(BACKGROUND_POLL_MS - 1);
    expect(listOnboardings).toHaveBeenCalledOnce();
    await poll(1);
    expect(titles()).toEqual(['New onboarding application']);
    await poll();
    expect(titles()).toHaveLength(1);
  });

  it('observes operator pool access requests on entry and follows their confirmed decisions', async () => {
    vi.useFakeTimers();
    const pending: PoolAccessRequest = {
      id: 'access-pending',
      poolId: POOL_ID,
      trader: TRADER.partyId!,
      displayName: TRADER.displayName,
      status: 'PENDING',
      createdAt: '2026-10-10T12:00:00Z',
      updatedAt: '2026-10-10T12:00:00Z',
    };
    let requests: PoolAccessRequest[] = [
      pending,
      { ...pending, id: 'past-approved', status: 'APPROVED' },
      { ...pending, id: 'past-rejected', status: 'REJECTED' },
    ];
    const listAccessRequests = vi.fn(() => Promise.resolve(requests));
    const client = testClient({ governance: { listAccessRequests } });
    const view = render(show(client, OPERATOR, { sections: ['operator-access'] }));
    await flush();
    expect(titles()).toEqual(['Pool access awaiting review']);
    expect(screen.getByRole('listitem')).toHaveAttribute('data-destination', 'operator-access');
    expect(screen.getByLabelText('Unread notifications')).toHaveTextContent('1');
    fireEvent.click(screen.getByRole('button', { name: 'Read all observations' }));
    await poll();
    expect(screen.getByLabelText('Unread notifications')).toHaveTextContent('0');
    expect(titles()).toHaveLength(1);

    requests = requests.map((request) => (request.id === pending.id ? { ...request, status: 'APPROVING' } : request));
    await refresh();
    expect(titles()[0]).toBe('Pool access approval sent');
    expect(titles()).not.toContain('Pool access approved');
    requests = requests.map((request) => (request.id === pending.id ? { ...request, status: 'APPROVED' } : request));
    await poll();
    expect(titles()[0]).toBe('Pool access approved');
    expect(screen.getAllByRole('listitem')[0]).toHaveAttribute('data-tone', 'success');
    await poll();
    expect(titles()).toHaveLength(3);
    view.rerender(show(client, OPERATOR, { sections: [] }));
    await flush();
    await refresh();
    expect(listAccessRequests).toHaveBeenCalledTimes(5);
  });

  it.each([TRADER, DVV])('does not start operator access observations for role $role', async (profile) => {
    const listAccessRequests = vi.fn<DexClient['governance']['listAccessRequests']>().mockResolvedValue([]);
    const listOnboardings = vi.fn<DexClient['admin']['listOnboardings']>().mockResolvedValue([]);
    render(
      show(testClient({ governance: { listAccessRequests }, admin: { listOnboardings } }), profile, {
        sections: ['operator-access', 'operator-onboardings'],
      }),
    );
    await flush();
    await refresh();
    expect(listAccessRequests).not.toHaveBeenCalled();
    expect(listOnboardings).not.toHaveBeenCalled();
    expect(titles()).toEqual([]);
  });

  it('runs only feeds whose sections the app makes available, baselining newly reachable sections', async () => {
    const listOnboardings = vi.fn<DexClient['admin']['listOnboardings']>().mockResolvedValue([]);
    const listPoolProposals = vi
      .fn<DexClient['admin']['listPoolProposals']>()
      .mockResolvedValue([proposal({ status: 'CREATED' })]);
    const list = vi.fn<DexClient['admin']['settlements']['list']>().mockResolvedValue([]);
    const client = testClient({ admin: { listOnboardings, listPoolProposals }, settlements: { list } });
    const view = render(show(client, OPERATOR, { sections: ['operator-onboardings'] }));
    await flush();
    expect(listOnboardings).toHaveBeenCalledOnce();
    expect(listPoolProposals).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    view.rerender(show(client, OPERATOR, { sections: ['operator-pools'] }));
    await flush();
    expect(listPoolProposals).toHaveBeenCalledOnce();
    expect(titles()).toEqual([]);
    await refresh();
    expect(listOnboardings).toHaveBeenCalledOnce();
    expect(listPoolProposals).toHaveBeenCalledTimes(2);
    expect(list).not.toHaveBeenCalled();
  });

  it('shows the newest activity change as the latest notification when a page changes in one read', async () => {
    let requests: TaggedRequest[] = [];
    render(
      show(
        testClient({
          onboarding: { mine: () => Promise.resolve(onboarded()) },
          activity: () => Promise.resolve({ items: requests, nextCursor: null }),
          tokens: { faucetStatus: () => Promise.resolve(AVAILABLE) },
        }),
      ),
    );
    await flush();
    requests = [
      { type: 'swap', request: swap({ status: 'SETTLED', createdAt: '2026-10-06T12:02:00Z' }) },
      { type: 'deposit', request: deposit({ status: 'SETTLED', createdAt: '2026-10-06T12:01:00Z' }) },
      { type: 'withdraw', request: withdrawal({ status: 'SETTLED', createdAt: '2026-10-06T12:00:00Z' }) },
    ];
    await refresh();
    expect(titles()).toEqual(['Swap settled', 'Deposit settled', 'Withdrawal settled']);
    expect(screen.getByLabelText('Latest notification')).toHaveTextContent('Swap settled');
  });

  it('silently discovers old unfinished requests across every page and then follows them without rescanning', async () => {
    vi.useFakeTimers();
    const latest: TaggedRequest = {
      type: 'swap',
      request: swap({ swapId: 'latest-swap', status: 'READY', updatedAt: '2026-10-06T12:00:02Z' }),
    };
    const staleLatest: TaggedRequest = {
      type: 'swap',
      request: { ...latest.request, status: 'SUBMITTING', updatedAt: '2026-10-06T12:00:01Z' },
    };
    const oldSwap = swap({ swapId: 'old-swap' });
    const oldDeposit = deposit({ requestId: 'old-deposit' });
    const oldWithdrawal = withdrawal({ requestId: 'old-withdrawal' });
    const activity = vi.fn<DexClient['activity']>().mockImplementation(async (query) => {
      if (!query?.unfinished) return { items: [latest], nextCursor: 'older-history' };
      return query.cursor
        ? { items: [{ type: 'withdraw', request: oldWithdrawal }], nextCursor: null }
        : {
            items: [staleLatest, { type: 'swap', request: oldSwap }, { type: 'deposit', request: oldDeposit }],
            nextCursor: 'older-unfinished',
          };
    });
    const getSwap = vi.fn<DexClient['swaps']['get']>().mockResolvedValue({ ...oldSwap, status: 'SETTLED' });
    const getDeposit = vi.fn<DexClient['lp']['getDeposit']>().mockResolvedValue({ ...oldDeposit, status: 'SETTLED' });
    const getWithdrawal = vi
      .fn<DexClient['lp']['getWithdrawal']>()
      .mockResolvedValue({ ...oldWithdrawal, status: 'SETTLED' });
    render(
      show(
        testClient({
          onboarding: { mine: () => Promise.resolve(onboarded()) },
          activity,
          swaps: { get: getSwap },
          lp: { getDeposit, getWithdrawal },
        }),
      ),
    );
    await flush();
    expect(titles()).toEqual([]);
    expect(activity).toHaveBeenCalledWith({ limit: 100 }, { signal: expect.any(AbortSignal) });
    expect(activity).toHaveBeenCalledWith({ unfinished: true, limit: 100 }, { signal: expect.any(AbortSignal) });
    expect(activity).toHaveBeenCalledWith(
      { unfinished: true, limit: 100, cursor: 'older-unfinished' },
      { signal: expect.any(AbortSignal) },
    );
    expect(activity).toHaveBeenCalledTimes(3);
    expect(getSwap).not.toHaveBeenCalled();
    expect(getDeposit).not.toHaveBeenCalled();
    expect(getWithdrawal).not.toHaveBeenCalled();

    await refresh();
    expect(titles()).toEqual(expect.arrayContaining(['Swap settled', 'Deposit settled', 'Withdrawal settled']));
    expect(titles()).toHaveLength(3);
    expect(getSwap).toHaveBeenCalledExactlyOnceWith(oldSwap.swapId, { signal: expect.any(AbortSignal) });
    expect(getDeposit).toHaveBeenCalledExactlyOnceWith(oldDeposit.requestId, { signal: expect.any(AbortSignal) });
    expect(getWithdrawal).toHaveBeenCalledExactlyOnceWith(oldWithdrawal.requestId, {
      signal: expect.any(AbortSignal),
    });
    await refresh();
    expect(titles()).toHaveLength(3);
    expect(activity.mock.calls.filter(([query]) => query?.unfinished)).toHaveLength(2);
    expect(activity.mock.calls.filter(([query]) => !query?.unfinished)).toHaveLength(3);
    expect(getSwap).toHaveBeenCalledOnce();
    expect(getDeposit).toHaveBeenCalledOnce();
    expect(getWithdrawal).toHaveBeenCalledOnce();
    const burst: TaggedRequest[] = Array.from({ length: 100 }, (_, index) => ({
      type: 'swap',
      request: swap({ swapId: `new-${index}`, status: 'PREPARED' }),
    }));
    const between = deposit({ requestId: 'between-pages', status: 'READY' });
    activity.mockImplementation(async (query) =>
      query?.cursor
        ? { items: [{ type: 'deposit', request: between }, latest], nextCursor: null }
        : { items: burst, nextCursor: 'gap' },
    );
    await refresh();
    expect(titles()).toHaveLength(4);
    expect(titles()).toContain('Deposit queued');
    expect(activity).toHaveBeenCalledWith({ limit: 100, cursor: 'gap' }, { signal: expect.any(AbortSignal) });
    activity.mockResolvedValue({ items: burst, nextCursor: null });
    getDeposit.mockResolvedValue({ ...between, status: 'SETTLED' });
    await refresh();
    expect(getDeposit).toHaveBeenLastCalledWith(between.requestId, { signal: expect.any(AbortSignal) });
    expect(titles()).toHaveLength(5);
    expect(activity.mock.calls.filter(([query]) => query?.unfinished)).toHaveLength(2);
  });

  it('retries an incomplete initial scan before establishing a silent activity baseline', async () => {
    vi.useFakeTimers();
    const oldSwap = swap({ swapId: 'old-swap' });
    const oldDeposit = deposit({ requestId: 'old-deposit' });
    let latest: readonly TaggedRequest[] = [];
    let unavailable = true;
    const activity = vi.fn<DexClient['activity']>().mockImplementation(async (query) => {
      if (!query?.unfinished) return { items: latest, nextCursor: null };
      if (!query.cursor) {
        return { items: [{ type: 'swap', request: oldSwap }], nextCursor: 'older-unfinished' };
      }
      if (unavailable) throw new Error('Older activity unavailable');
      return { items: [{ type: 'deposit', request: oldDeposit }], nextCursor: null };
    });
    const getSwap = vi.fn<DexClient['swaps']['get']>().mockResolvedValue({ ...oldSwap, status: 'SETTLED' });
    const getDeposit = vi.fn<DexClient['lp']['getDeposit']>().mockResolvedValue({ ...oldDeposit, status: 'SETTLED' });
    render(
      show(
        testClient({
          onboarding: { mine: () => Promise.resolve(onboarded()) },
          activity,
          swaps: { get: getSwap },
          lp: { getDeposit },
        }),
      ),
    );
    await flush();
    expect(titles()).toEqual([]);
    expect(activity).toHaveBeenCalledTimes(3);
    expect(getSwap).not.toHaveBeenCalled();
    expect(getDeposit).not.toHaveBeenCalled();

    unavailable = false;
    latest = [{ type: 'swap', request: swap({ swapId: 'settled-before-baseline', status: 'SETTLED' }) }];
    await refresh();
    expect(titles()).toEqual([]);
    expect(activity).toHaveBeenCalledTimes(6);
    expect(activity.mock.calls.filter(([query]) => query?.unfinished)).toHaveLength(4);
    expect(getSwap).not.toHaveBeenCalled();
    expect(getDeposit).not.toHaveBeenCalled();

    await refresh();
    expect(titles()).toEqual(expect.arrayContaining(['Swap settled', 'Deposit settled']));
    expect(titles()).toHaveLength(2);
    expect(activity).toHaveBeenCalledTimes(7);
    expect(activity.mock.calls.filter(([query]) => query?.unfinished)).toHaveLength(4);
    expect(getSwap).toHaveBeenCalledExactlyOnceWith(oldSwap.swapId, { signal: expect.any(AbortSignal) });
    expect(getDeposit).toHaveBeenCalledExactlyOnceWith(oldDeposit.requestId, { signal: expect.any(AbortSignal) });
  });

  it('shows the newest settlement batch change as the latest notification', async () => {
    let batches = [
      settlement({ settlementId: 'newest', status: 'SUBMITTING', createdAt: '2026-10-06T12:01:00Z' }),
      settlement({ settlementId: 'oldest', status: 'SUBMITTING', createdAt: '2026-10-06T12:00:00Z' }),
    ];
    render(
      show(
        testClient({
          admin: { listOnboardings: () => Promise.resolve([]), listPoolProposals: () => Promise.resolve([]) },
          settlements: { list: () => Promise.resolve(batches) },
        }),
        OPERATOR,
        { operating: true },
      ),
    );
    await flush();
    batches = [
      { ...batches[0]!, status: 'CONFIRMED' },
      { ...batches[1]!, status: 'REJECTED' },
    ];
    await refresh();
    expect(titles()).toEqual(['Settlement confirmed', 'Settlement rejected']);
    expect(screen.getByLabelText('Latest notification')).toHaveTextContent('Settlement confirmed');
  });

  it.each(['created', 'proposals', 'mixed'] as const)(
    'shows the newest pool change as latest across %s records',
    async (kind) => {
      let proposals: PoolProposalRecord[] = [];
      const listPoolProposals = () => Promise.resolve(proposals);
      render(
        show(
          testClient({
            admin: { listOnboardings: () => Promise.resolve([]), listPoolProposals },
            governance: { listPoolProposals },
            settlements: { list: () => Promise.resolve([]) },
          }),
          kind === 'proposals' ? DVV : OPERATOR,
          { operating: kind !== 'proposals' },
        ),
      );
      await flush();
      proposals = [
        proposal({
          proposalId: 'newest',
          name: 'Newest pool',
          status: kind === 'proposals' ? 'PENDING' : 'CREATED',
          createdAt: '2026-10-06T12:01:00Z',
        }),
        proposal({
          proposalId: 'oldest',
          name: 'Oldest pool',
          status: kind === 'created' ? 'CREATED' : 'PENDING',
          createdAt: '2026-10-06T12:00:00Z',
        }),
      ];
      await refresh();
      const suffix = kind === 'proposals' ? 'NEW' : 'CREATED';
      const latest = screen.getByLabelText('Latest notification');
      expect(latest).toHaveAttribute('data-id', `pool:newest:${suffix}`);
      expect(screen.getAllByRole('listitem')[0]).toHaveAttribute('data-id', `pool:newest:${suffix}`);
      expect(titles()).toHaveLength(2);
      await refresh();
      expect(titles()).toHaveLength(2);
    },
  );

  it('stops watching an absent faucet, including after unrelated action refreshes', async () => {
    vi.useFakeTimers();
    const faucetStatus = vi
      .fn<DexClient['tokens']['faucetStatus']>()
      .mockRejectedValue(new DomainError('Resource not found', 'NOT_FOUND'));
    const activity = vi.fn<DexClient['activity']>().mockResolvedValue({ items: [], nextCursor: null });
    render(
      show(
        testClient({
          onboarding: { mine: () => Promise.resolve(onboarded()) },
          activity,
          tokens: { faucetStatus },
        }),
      ),
    );
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    await refresh();
    await refresh();
    expect(faucetStatus).toHaveBeenCalledOnce();
    expect(activity.mock.calls.length).toBeGreaterThan(1);
    expect(titles()).toEqual([]);
  });

  it('recovers from an initial temporary faucet failure and observes later claims', async () => {
    vi.useFakeTimers();
    const faucetStatus = vi
      .fn<DexClient['tokens']['faucetStatus']>()
      .mockRejectedValueOnce(new Error('The venue is unreachable'))
      .mockResolvedValueOnce(AVAILABLE)
      .mockResolvedValue({ ...AVAILABLE, status: 'COMPLETED' });
    render(
      show(
        testClient({
          onboarding: { mine: () => Promise.resolve(onboarded()) },
          activity: () => Promise.resolve({ items: [], nextCursor: null }),
          tokens: { faucetStatus },
        }),
      ),
    );
    await flush();
    expect(faucetStatus).toHaveBeenCalledOnce();
    await poll(BACKGROUND_POLL_MS - 1);
    expect(faucetStatus).toHaveBeenCalledOnce();
    await poll(1);
    expect(faucetStatus).toHaveBeenCalledTimes(2);
    expect(titles()).toEqual([]);
    await poll();
    expect(titles()).toEqual(['Faucet claim confirmed']);
  });

  it('keeps each source silent until its first successful read, then observes polling and action refreshes', async () => {
    vi.useFakeTimers();
    const mine = onboarded();
    const claim: FaucetResult = { ...AVAILABLE, status: 'COMPLETED' };
    let requests: TaggedRequest[] = [{ type: 'swap', request: swap() }];
    const activity = vi
      .fn<DexClient['activity']>()
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockImplementation(() => Promise.resolve({ items: requests, nextCursor: null }));
    const client = testClient({
      onboarding: { mine: () => Promise.resolve(mine) },
      activity,
      tokens: { faucetStatus: () => Promise.resolve(claim) },
    });
    render(show(client));
    await flush();
    expect(titles()).toEqual([]);
    requests = [{ type: 'swap', request: swap({ status: 'SETTLED' }) }];
    await refresh();
    expect(titles()).toEqual([]);

    requests = [...requests, { type: 'deposit', request: deposit({ status: 'SUBMITTING' }) }];
    await poll();
    expect(titles()).toEqual(['Deposit sent']);
    requests = [requests[0]!, { type: 'deposit', request: deposit({ status: 'SETTLED' }) }];
    activity.mockRejectedValueOnce(new Error('Refresh failed'));
    await refresh();
    expect(titles()).toEqual(['Deposit sent']);
    await refresh();
    expect(titles()).toEqual(['Deposit settled', 'Deposit sent']);
    await poll();
    expect(titles()).toEqual(['Deposit settled', 'Deposit sent']);
  });

  it.each(['swap', 'deposit', 'withdraw'] as const)(
    'announces each %s settlement retry while repeated observations stay quiet',
    async (type) => {
      vi.useFakeTimers();
      const request = (status: 'READY' | 'BLOCKED' | 'SETTLING', second: number): TaggedRequest => {
        const updatedAt = `2026-10-06T12:00:0${second}Z`;
        return type === 'swap'
          ? { type, request: swap({ status, updatedAt }) }
          : type === 'deposit'
            ? { type, request: deposit({ status, updatedAt }) }
            : { type, request: withdrawal({ status, updatedAt }) };
      };
      let current = request('READY', 0);
      const client = testClient({
        onboarding: { mine: () => Promise.resolve(onboarded()) },
        activity: () => Promise.resolve({ items: [current], nextCursor: null }),
        tokens: { faucetStatus: () => Promise.resolve(AVAILABLE) },
      });
      render(show(client));
      await flush();
      expect(titles()).toEqual([]);
      current = request('SETTLING', 1);
      await refresh();
      current = request('BLOCKED', 2);
      await refresh();
      current = request('SETTLING', 3);
      await refresh();
      const name = type === 'swap' ? 'Swap' : type === 'deposit' ? 'Deposit' : 'Withdrawal';
      const settling = screen.getAllByRole('listitem').filter((item) => item.textContent === `${name} settling`);
      expect(settling).toHaveLength(2);
      expect(new Set(settling.map((item) => item.getAttribute('data-id'))).size).toBe(2);
      expect(titles()).toHaveLength(3);
      // A timestamp refresh alone is not another dispatch transition.
      current = request('SETTLING', 4);
      await poll();
      await poll();
      expect(titles()).toHaveLength(3);
    },
  );

  it.each([false, true])(
    'announces each observed faucet attempt while repeated reads stay quiet (source remount: %s)',
    async (remount) => {
      vi.useFakeTimers();
      let claim = AVAILABLE;
      const client = testClient({
        onboarding: { mine: () => Promise.resolve(onboarded()) },
        activity: () => Promise.resolve({ items: [], nextCursor: null }),
        tokens: { faucetStatus: () => Promise.resolve(claim) },
      });
      const view = render(show(client));
      await flush();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt === 1 && remount) {
          view.rerender(show(client, TRADER, { observing: false }));
          claim = AVAILABLE;
          view.rerender(show(client));
          await flush();
        }
        for (const next of [
          { ...AVAILABLE, preparationId: 'prep-faucet', status: 'PREPARED' as const },
          { ...AVAILABLE, preparationId: 'prep-faucet', status: 'SUBMITTING' as const },
          {
            ...AVAILABLE,
            preparationId: 'prep-faucet',
            status: 'UNRESOLVED' as const,
            errorCode: 'CLAIM_UNRESOLVED',
            error: 'Checking the ledger',
          },
          {
            ...AVAILABLE,
            errorCode: 'CLAIM_REJECTED',
            error: 'The previous claim did not commit; prepare a new signing request',
          },
        ]) {
          claim = next;
          await refresh();
        }
      }
      for (const title of ['Faucet request sent', 'Faucet outcome unknown', 'Faucet claim needs attention']) {
        expect(titles().filter((item) => item === title)).toHaveLength(2);
      }
      const events = screen.getAllByRole('listitem');
      expect(events).toHaveLength(6);
      expect(new Set(events.map((item) => item.getAttribute('data-id'))).size).toBe(6);
      claim = { ...claim };
      await refresh();
      await poll();
      expect(titles()).toHaveLength(6);
    },
  );

  it('enables trader reads when the observed party confirms even if the profile is stale', async () => {
    const profile = { ...TRADER, partyId: null };
    let mine = onboarded({ party: null, review: null, status: 'AWAITING_REVIEW_AND_PARTY', ledgerSteps: [] });
    const activity = vi.fn<DexClient['activity']>().mockResolvedValue({ items: [], nextCursor: null });
    const faucetStatus = vi.fn<DexClient['tokens']['faucetStatus']>().mockResolvedValue(AVAILABLE);
    render(
      show(
        testClient({ onboarding: { mine: () => Promise.resolve(mine) }, activity, tokens: { faucetStatus } }),
        profile,
      ),
    );
    await flush();
    expect(activity).not.toHaveBeenCalled();
    expect(faucetStatus).not.toHaveBeenCalled();
    mine = onboarded();
    await refresh();
    expect(activity).toHaveBeenCalledTimes(2);
    expect(activity).toHaveBeenCalledWith({ limit: 100 }, { signal: expect.any(AbortSignal) });
    expect(activity).toHaveBeenCalledWith({ unfinished: true, limit: 100 }, { signal: expect.any(AbortSignal) });
    expect(faucetStatus).toHaveBeenCalledOnce();
    expect(titles()).toContain('Party registered');
  });

  it('announces a new application after an empty baseline, including outcomes already confirmed between reads', async () => {
    let mine: Onboarding | null = null;
    const client = testClient({
      onboarding: { mine: () => Promise.resolve(mine) },
      activity: () => Promise.resolve({ items: [], nextCursor: null }),
      tokens: { faucetStatus: () => Promise.resolve(AVAILABLE) },
    });
    render(show(client, { ...TRADER, partyId: null }));
    await flush();
    expect(titles()).toEqual([]);
    mine = onboarded();
    await refresh();
    expect(titles()).toEqual(
      expect.arrayContaining([
        'Application submitted',
        'Application approved',
        'Party registered',
        'KYC attestation confirmed',
        'Onboarding completed',
      ]),
    );
    expect(titles()).toHaveLength(5);
    await refresh();
    expect(titles()).toHaveLength(5);
  });

  it('keeps unsupported demo feeds idle while observing its own onboarding', async () => {
    let mine = onboarded({ review: null, status: 'AWAITING_REVIEW_AND_PARTY', party: null, ledgerSteps: [] });
    const activity = vi.fn<DexClient['activity']>();
    const faucetStatus = vi.fn<DexClient['tokens']['faucetStatus']>();
    const client = testClient({
      onboarding: { mine: () => Promise.resolve(mine) },
      activity,
      tokens: { faucetStatus },
    });
    render(show(client, TRADER, { demo: DEMO }));
    await flush();
    mine = onboarded({ party: null, ledgerSteps: [], status: 'AWAITING_PARTY' });
    await refresh();
    expect(titles()).toEqual(['Application approved']);
    expect(activity).not.toHaveBeenCalled();
    expect(faucetStatus).not.toHaveBeenCalled();
  });

  it('observes demo operator applications without calling its unsupported pool or settlement feeds', async () => {
    let queue: Onboarding[] = [];
    const listOnboardings = vi.fn(() => Promise.resolve(queue));
    const listPoolProposals = vi.fn<DexClient['admin']['listPoolProposals']>();
    const list = vi.fn<DexClient['admin']['settlements']['list']>();
    render(
      show(testClient({ admin: { listOnboardings, listPoolProposals }, settlements: { list } }), OPERATOR, {
        demo: DEMO,
      }),
    );
    await flush();
    queue = [onboarded({ review: null })];
    await refresh();
    expect(titles()).toEqual(['New onboarding application']);
    expect(listPoolProposals).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('starts global admin observations only for the active operator and silently baselines activation', async () => {
    let batches = [settlement({ status: 'SUBMITTING', after: null })];
    const list = vi.fn<DexClient['admin']['settlements']['list']>().mockImplementation(() => Promise.resolve(batches));
    const get = vi.fn<DexClient['admin']['settlements']['get']>().mockResolvedValue(settlement());
    const listPoolProposals = vi.fn<DexClient['admin']['listPoolProposals']>().mockResolvedValue([]);
    const listOnboardings = vi.fn<DexClient['admin']['listOnboardings']>().mockResolvedValue([]);
    const client = testClient({ admin: { listOnboardings, listPoolProposals }, settlements: { list, get } });
    const view = render(show(client, OPERATOR));
    await flush();
    expect(list).not.toHaveBeenCalled();
    expect(listPoolProposals).not.toHaveBeenCalled();
    expect(listOnboardings).not.toHaveBeenCalled();
    view.rerender(show(client, OPERATOR, { operating: true }));
    await flush();
    expect(list).toHaveBeenCalledWith(undefined, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(titles()).toEqual([]);
    batches = [];
    await refresh();
    expect(titles()).toEqual(['Settlement confirmed']);
    expect(get).toHaveBeenCalledWith(
      settlement().settlementId,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    view.rerender(show(client, OPERATOR));
    await flush();
    await refresh();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('observes new DVV proposals and waits for the acceptance permission to finish', async () => {
    let proposals: PoolProposalRecord[] = [];
    const listPoolProposals = vi.fn(() => Promise.resolve(proposals));
    const adminPools = vi.fn<DexClient['admin']['listPoolProposals']>();
    render(show(testClient({ governance: { listPoolProposals }, admin: { listPoolProposals: adminPools } }), DVV));
    await flush();
    proposals = [proposal()];
    await refresh();
    expect(titles()).toEqual(['New pool proposal']);
    proposals = [proposal({ status: 'CREATED', poolId: POOL.poolId, decisionPending: true })];
    await refresh();
    expect(titles()).not.toContain(`${POOL.name} created`);
    proposals = [proposal({ status: 'CREATED', poolId: POOL.poolId })];
    await refresh();
    expect(titles()).toContain(`${POOL.name} created`);
    expect(adminPools).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'announces each decision retry and failure, with unknown outcomes kept separate (authority: %s)',
    async (authority) => {
      vi.useFakeTimers();
      let proposals = [proposal()];
      const listPoolProposals = () => Promise.resolve(proposals);
      const client = testClient({
        admin: { listOnboardings: () => Promise.resolve([]), listPoolProposals },
        governance: { listPoolProposals },
        settlements: { list: () => Promise.resolve([]) },
      });
      render(show(client, authority ? DVV : OPERATOR, { operating: !authority }));
      await flush();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        proposals = [
          proposal({ status: 'SUBMITTING', decisionPending: true, updatedAt: `2026-10-06T12:00:0${attempt * 3 + 1}Z` }),
        ];
        await refresh();
        proposals = [
          proposal({ status: 'UNRESOLVED', decisionPending: true, updatedAt: `2026-10-06T12:00:0${attempt * 3 + 2}Z` }),
        ];
        await refresh();
        proposals = [
          proposal({
            error: 'The decision could not be completed. Check the proposal before retrying.',
            updatedAt: `2026-10-06T12:00:0${attempt * 3 + 3}Z`,
          }),
        ];
        await refresh();
      }
      for (const title of [
        `${POOL.name} decision pending`,
        `${POOL.name} decision outcome unknown`,
        `${POOL.name} decision failed`,
      ]) {
        expect(titles().filter((item) => item === title)).toHaveLength(2);
      }
      const events = screen.getAllByRole('listitem');
      for (const event of events) {
        const tone =
          event.textContent === `${POOL.name} decision pending`
            ? 'info'
            : event.textContent === `${POOL.name} decision outcome unknown`
              ? 'warning'
              : 'error';
        expect(event).toHaveAttribute('data-tone', tone);
      }
      expect(events).toHaveLength(6);
      expect(new Set(events.map((item) => item.getAttribute('data-id'))).size).toBe(6);
      proposals = [{ ...proposals[0]!, updatedAt: '2026-10-06T12:00:59Z' }];
      await refresh();
      await poll();
      expect(titles()).toHaveLength(6);
    },
  );

  it.each([false, true])(
    'announces withdrawal retries and their actual outcomes (authority: %s)',
    async (authority) => {
      vi.useFakeTimers();
      let proposals = [proposal()];
      const listPoolProposals = () => Promise.resolve(proposals);
      const client = testClient({
        admin: { listOnboardings: () => Promise.resolve([]), listPoolProposals },
        governance: { listPoolProposals },
        settlements: { list: () => Promise.resolve([]) },
      });
      render(show(client, authority ? DVV : OPERATOR, { operating: !authority }));
      await flush();
      proposals = [proposal({ status: 'SUBMITTING', updatedAt: '2026-10-06T12:00:01Z' })];
      await refresh();
      await refresh();
      proposals = [proposal({ error: 'Withdrawal was rejected. Try again.', updatedAt: '2026-10-06T12:00:02Z' })];
      await refresh();
      await refresh();
      proposals = [proposal({ status: 'SUBMITTING', updatedAt: '2026-10-06T12:00:03Z' })];
      await refresh();
      proposals = [proposal({ status: 'UNRESOLVED', updatedAt: '2026-10-06T12:00:04Z' })];
      await refresh();
      proposals = [proposal({ status: 'WITHDRAWN', updatedAt: '2026-10-06T12:00:05Z' })];
      await refresh();
      expect(titles()).toEqual([
        `${POOL.name} proposal withdrawn`,
        `${POOL.name} withdrawal outcome unknown`,
        `${POOL.name} withdrawal sent`,
        `${POOL.name} withdrawal needs attention`,
        `${POOL.name} withdrawal sent`,
      ]);
      const events = screen.getAllByRole('listitem');
      expect(events.map((event) => event.getAttribute('data-tone'))).toEqual([
        'success',
        'warning',
        'info',
        'error',
        'info',
      ]);
      expect(new Set(events.map((event) => event.getAttribute('data-id'))).size).toBe(5);
      proposals = [{ ...proposals[0]!, updatedAt: '2026-10-06T12:00:59Z' }];
      await refresh();
      await poll();
      expect(titles()).toHaveLength(5);
    },
  );

  it('drops late reads after an account switch and silently establishes the new account baseline', async () => {
    let resolveOld!: (value: FaucetResult) => void;
    let oldSignal: AbortSignal | undefined;
    const oldFaucet = vi
      .fn<DexClient['tokens']['faucetStatus']>()
      .mockResolvedValueOnce(AVAILABLE)
      .mockImplementationOnce((_query, options) => {
        oldSignal = options?.signal;
        return new Promise((resolve) => {
          resolveOld = resolve;
        });
      })
      .mockResolvedValue({ ...AVAILABLE, status: 'COMPLETED' });
    const common = {
      onboarding: { mine: () => Promise.resolve(onboarded()) },
      activity: () => Promise.resolve({ items: [], nextCursor: null }),
    };
    const oldClient = testClient({ ...common, tokens: { faucetStatus: oldFaucet } });
    const view = render(show(oldClient));
    await flush();
    await refresh();
    view.rerender(show(oldClient, { ...TRADER, accountId: 'another-trader' }));
    await flush();
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => {
      resolveOld({ ...AVAILABLE, status: 'COMPLETED' });
    });
    expect(titles()).toEqual([]);
    await refresh();
    expect(titles()).toEqual([]);
  });

  it('starts new baselines when the client changes for the same account', async () => {
    const common = {
      onboarding: { mine: () => Promise.resolve(onboarded()) },
      tokens: { faucetStatus: () => Promise.resolve(AVAILABLE) },
    };
    const oldClient = testClient({
      ...common,
      activity: () => Promise.resolve({ items: [{ type: 'swap', request: swap() }], nextCursor: null }),
    });
    let current = swap({ status: 'SETTLED' });
    const newClient = testClient({
      ...common,
      activity: () => Promise.resolve({ items: [{ type: 'swap', request: current }], nextCursor: null }),
    });
    const view = render(show(oldClient));
    await flush();
    view.rerender(show(newClient));
    await flush();
    expect(titles()).toEqual([]);
    current = swap({ swapId: 'new-swap', status: 'UNRESOLVED' });
    await refresh();
    expect(titles()).toEqual(['Swap outcome unknown']);
  });

  it('silently baselines DVV governance after its source becomes unavailable during a client change', async () => {
    const client = testClient({});
    const pending = succession();
    const venue = (pool: GovernancePool): GovernanceStatus => ({ ...GOVERNANCE, pools: [pool] });
    const view = render(show(client, DVV, { sections: ['active-pools'], status: governance(venue(pending)) }));
    await flush();
    view.rerender(show(client, DVV, { sections: ['active-pools'], status: { ...governance(), data: undefined } }));
    await flush();
    const accepted = {
      ...pending,
      proposal: null,
      delegated: true,
      operatorChangePending: true,
      lastDecision: {
        ...pending.proposal!,
        action: 'accept' as const,
        actor: 'next::1220next',
        decidedAt: '2026-10-06T12:30:00Z',
      },
    };
    view.rerender(show(client, DVV, { sections: ['active-pools'], status: governance(venue(accepted)) }));
    await flush();
    expect(titles()).toEqual([]);
    view.rerender(
      show(client, DVV, {
        sections: ['active-pools'],
        status: governance(venue({ ...accepted, operatorChangePending: false })),
      }),
    );
    await flush();
    expect(titles()).toEqual([`${POOL.name} succession ready`]);
  });

  it('announces a fresh pool activation to the DVV when an operator has already operated that pool', async () => {
    const client = testClient({});
    const operatorA = GOVERNANCE.activeOperator;
    const operatorB = 'next::1220next';
    let current = { ...GOVERNANCE, pools: [succession({ proposal: null, delegated: true, operatorReady: true })] };
    const view = render(show(client, DVV, { sections: ['active-pools'], status: governance(current) }));
    await flush();
    for (const [index, successor] of [operatorB, operatorA, operatorB].entries()) {
      current = {
        ...current,
        pools: [
          succession({
            proposal: null,
            delegated: true,
            currentOperator: successor,
            operatorReady: false,
            lastDecision: {
              proposalId: `handover-${index + 1}`,
              previousOperator: current.pools[0]!.currentOperator,
              successor,
              actor: successor,
              action: 'accept',
              decidedAt: `2026-10-06T12:0${index}:00Z`,
            },
          }),
        ],
      };
      view.rerender(show(client, DVV, { sections: ['active-pools'], status: governance(current) }));
      await flush();
      current = { ...current, pools: current.pools.map((pool) => ({ ...pool, operatorReady: true })) };
      view.rerender(show(client, DVV, { sections: ['active-pools'], status: governance(current) }));
      await flush();
    }
    const changes = screen
      .getAllByRole('listitem')
      .filter((item) => item.textContent === `${POOL.name} operator activated`);
    expect(changes).toHaveLength(3);
    expect(new Set(changes.map((item) => item.getAttribute('data-id'))).size).toBe(3);
    expect(titles()).toHaveLength(6);
    view.rerender(
      show(client, DVV, { sections: ['active-pools'], status: governance({ ...current, candidates: [] }) }),
    );
    await flush();
    expect(titles()).toHaveLength(6);
  });
});

describe('requests that leave the newest activity page', () => {
  it('stops reading elapsed preparations while following live preparations and expired requests with locked funds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-10-10T12:00:00Z');
    const expiringAt = '2026-10-10T12:00:10Z';
    const lockedAt = '2026-10-10T11:59:59Z';
    const deadlines = [
      ['expiring', expiringAt],
      ['live', '2026-10-10T12:00:20Z'],
    ] as const;
    const swaps = [
      ...deadlines.map(([label, settlementDeadline]) =>
        swap({ swapId: `${label}-swap`, status: 'PREPARED', settlementDeadline, allocationCids: [] }),
      ),
      swap({ swapId: 'locked-swap', status: 'EXPIRED', settlementDeadline: lockedAt, canWithdraw: true }),
    ];
    const deposits = [
      ...deadlines.map(([label, settlementDeadline]) =>
        deposit({
          requestId: `${label}-deposit`,
          status: 'PREPARED',
          terms: { ...deposit().terms, settlementDeadline },
          allocationCids: [],
        }),
      ),
      deposit({
        requestId: 'locked-deposit',
        status: 'EXPIRED',
        terms: { ...deposit().terms, settlementDeadline: lockedAt },
        canRecover: true,
      }),
    ];
    const withdrawals = [
      ...deadlines.map(([label, settlementDeadline]) =>
        withdrawal({
          requestId: `${label}-withdrawal`,
          status: 'PREPARED',
          terms: { ...withdrawal().terms, settlementDeadline },
          allocationCids: [],
        }),
      ),
      withdrawal({
        requestId: 'locked-withdrawal',
        status: 'EXPIRED',
        terms: { ...withdrawal().terms, settlementDeadline: lockedAt },
        canRecover: true,
      }),
    ];
    let queued = false;
    const getSwap = vi.fn<DexClient['swaps']['get']>().mockImplementation(async (id) => {
      const request = swaps.find((item) => item.swapId === id)!;
      return queued && request.status === 'PREPARED' ? { ...request, status: 'READY' } : request;
    });
    const getDeposit = vi.fn<DexClient['lp']['getDeposit']>().mockImplementation(async (id) => {
      const request = deposits.find((item) => item.requestId === id)!;
      return queued && request.status === 'PREPARED' ? { ...request, status: 'READY' } : request;
    });
    const getWithdrawal = vi.fn<DexClient['lp']['getWithdrawal']>().mockImplementation(async (id) => {
      const request = withdrawals.find((item) => item.requestId === id)!;
      return queued && request.status === 'PREPARED' ? { ...request, status: 'READY' } : request;
    });
    const client = testClient({
      activity: () => Promise.resolve({ items: [], nextCursor: null }),
      swaps: { get: getSwap },
      lp: { getDeposit, getWithdrawal },
    });
    const known: TaggedRequest[] = [
      ...swaps.map((request) => ({ type: 'swap' as const, request })),
      ...deposits.map((request) => ({ type: 'deposit' as const, request })),
      ...withdrawals.map((request) => ({ type: 'withdraw' as const, request })),
    ];
    const signal = new AbortController().signal;
    const baseline = await loadActivityUpdates(client, known, signal);
    expect(baseline).toEqual(known);
    for (const get of [getSwap, getDeposit, getWithdrawal]) {
      expect(get).toHaveBeenCalledTimes(3);
      get.mockClear();
    }

    await vi.advanceTimersByTimeAsync(10_000);
    queued = true;
    const updated = await loadActivityUpdates(client, baseline, signal);
    expect(getSwap.mock.calls).toEqual([
      ['live-swap', { signal }],
      ['locked-swap', { signal }],
    ]);
    expect(getDeposit.mock.calls).toEqual([
      ['live-deposit', { signal }],
      ['locked-deposit', { signal }],
    ]);
    expect(getWithdrawal.mock.calls).toEqual([
      ['live-withdrawal', { signal }],
      ['locked-withdrawal', { signal }],
    ]);
    expect(updated.map((item) => item.request.status)).toEqual([
      'READY',
      'EXPIRED',
      'READY',
      'EXPIRED',
      'READY',
      'EXPIRED',
    ]);
    expect(
      updated
        .filter((item) => item.request.status === 'EXPIRED')
        .every((item) => item.request.allocationCids.length > 0),
    ).toBe(true);
    expect(activityNotificationsBetween(baseline, updated).map((notice) => notice.title)).toEqual([
      'Withdrawal queued',
      'Deposit queued',
      'Swap queued',
    ]);
  });

  it('merges duplicate requests by time across timestamps with different fractional precision', async () => {
    for (const [status, latestTime, unfinishedTime, expected] of [
      ['SUBMITTING', '2026-10-10T12:00:00Z', '2026-10-10T12:00:00.001Z', 'unfinished'],
      ['SETTLED', '2026-10-10T12:00:00.001000Z', '2026-10-10T12:00:00.001Z', 'latest'],
      ['SETTLED', '2026-10-10T12:00:00.001000Z', '2026-10-10T12:00:00.000999Z', 'latest'],
      ['SUBMITTING', '2026-10-10T12:00:00.001000000Z', '2026-10-10T12:00:00.001000001Z', 'unfinished'],
    ] as const) {
      const latest = swap({ status, updatedAt: latestTime });
      const unfinished = swap({ status: 'READY', updatedAt: unfinishedTime });
      const client = testClient({
        activity: (query) =>
          Promise.resolve({
            items: [{ type: 'swap', request: query?.unfinished ? unfinished : latest }],
            nextCursor: null,
          }),
      });
      const updated = await loadActivityUpdates(client, [], new AbortController().signal, true);
      expect(updated).toEqual([{ type: 'swap', request: expected === 'latest' ? latest : unfinished }]);
    }
  });

  it('limits concurrent reads while preserving every unfinished record and dropping only permanent misses', async () => {
    const known = Array.from({ length: 43 }, (_, index) => ({
      type: 'swap' as const,
      request: swap({ swapId: `request-${index}` }),
    }));
    const requests = new Map(known.map((item) => [item.request.swapId, item.request]));
    let active = 0;
    let peak = 0;
    const get = vi.fn<DexClient['swaps']['get']>().mockImplementation(async (id) => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      if (id === 'request-0') throw new DomainError('Resource not found', 'NOT_FOUND');
      if (id === 'request-1') throw new Error('Temporarily unavailable');
      return requests.get(id)!;
    });
    const client = testClient({
      activity: () => Promise.resolve({ items: [], nextCursor: null }),
      swaps: { get },
    });
    const signal = new AbortController().signal;
    const updated = await loadActivityUpdates(client, known, signal);
    expect(peak).toBeLessThanOrEqual(20);
    expect(get).toHaveBeenCalledTimes(43);
    expect(updated).toEqual(known.slice(1));
    await loadActivityUpdates(client, updated, signal);
    expect(get).toHaveBeenCalledTimes(85);
    expect(get.mock.calls.filter(([id]) => id === 'request-0')).toHaveLength(1);
    expect(get.mock.calls.filter(([id]) => id === 'request-1')).toHaveLength(2);
  });

  it('refreshes every known unfinished kind and retains individual failures without rereading final requests', async () => {
    const signal = new AbortController().signal;
    const queuedSwap = swap();
    const queuedDeposit = deposit();
    const queuedWithdrawal = withdrawal({ status: 'RECOVERING' });
    const finished = swap({ swapId: 'already-settled', status: 'SETTLED' });
    const getSwap = vi.fn<DexClient['swaps']['get']>().mockResolvedValue({ ...queuedSwap, status: 'SETTLED' });
    const getDeposit = vi.fn<DexClient['lp']['getDeposit']>().mockRejectedValue(new Error('Temporarily unavailable'));
    const getWithdrawal = vi
      .fn<DexClient['lp']['getWithdrawal']>()
      .mockResolvedValue({ ...queuedWithdrawal, status: 'RECOVERED' });
    const client = testClient({
      activity: () => Promise.resolve({ items: [], nextCursor: null }),
      swaps: { get: getSwap },
      lp: { getDeposit, getWithdrawal },
    });
    const known: TaggedRequest[] = [
      { type: 'swap', request: queuedSwap },
      { type: 'deposit', request: queuedDeposit },
      { type: 'withdraw', request: queuedWithdrawal },
      { type: 'swap', request: finished },
    ];
    const updated = await loadActivityUpdates(client, known, signal);
    expect(updated.map((item) => item.request.status)).toEqual(['SETTLED', 'READY', 'RECOVERED']);
    expect(getSwap).toHaveBeenCalledOnce();
    expect(getSwap).toHaveBeenCalledWith(queuedSwap.swapId, { signal });
    expect(getDeposit).toHaveBeenCalledWith(queuedDeposit.requestId, { signal });
    expect(getWithdrawal).toHaveBeenCalledWith(queuedWithdrawal.requestId, { signal });
    expect(activityNotificationsBetween(known, updated).map((notice) => notice.title)).toEqual([
      'Withdrawal recovery confirmed',
      'Swap settled',
    ]);
  });

  it('rejects aborted reads before requesting missing account records', async () => {
    const controller = new AbortController();
    const get = vi.fn<DexClient['swaps']['get']>();
    const client = testClient({
      activity: async () => {
        controller.abort();
        return { items: [], nextCursor: null };
      },
      swaps: { get },
    });
    await expect(
      loadActivityUpdates(client, [{ type: 'swap', request: swap() }], controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(get).not.toHaveBeenCalled();

    const scanning = new AbortController();
    const activity = vi.fn<DexClient['activity']>().mockImplementation(async (query) => {
      if (!query?.unfinished) return { items: [], nextCursor: null };
      scanning.abort();
      return {
        items: [{ type: 'swap', request: swap() }],
        nextCursor: 'older-unfinished',
      };
    });
    await expect(
      loadActivityUpdates(testClient({ activity, swaps: { get } }), [], scanning.signal, true),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(activity).toHaveBeenCalledTimes(2);
    expect(activity.mock.calls.some(([query]) => query?.cursor !== undefined)).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });
});

describe('notification outcome meaning', () => {
  it('distinguishes a queued swap from ledger submission', () => {
    const prepared: TaggedRequest = { type: 'swap', request: swap({ status: 'PREPARED' }) };
    const submitting: TaggedRequest = { type: 'swap', request: swap({ status: 'SUBMITTING' }) };
    const ready: TaggedRequest = { type: 'swap', request: swap({ status: 'READY' }) };
    expect(activityNotificationsBetween([prepared], [submitting])).toEqual([
      expect.objectContaining({ title: 'Swap sent', detail: 'Waiting for ledger confirmation.', tone: 'info' }),
    ]);
    expect(activityNotificationsBetween([submitting], [ready])).toEqual([
      expect.objectContaining({
        title: 'Swap queued',
        detail: POOL.name,
        tone: 'success',
        destination: { kind: 'request', type: 'swap', requestId: ready.request.swapId, poolId: POOL_ID },
      }),
    ]);
  });

  it.each(['swap', 'deposit', 'withdraw'] as const)(
    'distinguishes sent, unknown, queued and settled %s requests',
    (type) => {
      const requestId = `notified-${type}`;
      const poolId = `notified-${type}-pool`;
      const request = (
        status: 'PREPARED' | 'SUBMITTING' | 'UNRESOLVED' | 'READY' | 'SETTLING' | 'EXPIRED' | 'SETTLED',
      ): TaggedRequest =>
        type === 'swap'
          ? { type, request: swap({ status, swapId: requestId, poolId }) }
          : type === 'deposit'
            ? { type, request: deposit({ status, requestId, terms: { ...deposit().terms, poolId } }) }
            : { type, request: withdrawal({ status, requestId, terms: { ...withdrawal().terms, poolId } }) };
      const name = type === 'swap' ? 'Swap' : type === 'deposit' ? 'Deposit' : 'Withdrawal';
      for (const [before, after, ending, tone] of [
        ['PREPARED', 'SUBMITTING', 'sent', 'info'],
        ['SUBMITTING', 'UNRESOLVED', 'outcome unknown', 'warning'],
        ['UNRESOLVED', 'READY', 'queued', 'success'],
        ['READY', 'SETTLING', 'settling', 'info'],
        ['READY', 'EXPIRED', 'expired', 'warning'],
        ['READY', 'SETTLED', 'settled', 'success'],
      ] as const) {
        expect(activityNotificationsBetween([request(before)], [request(after)])).toEqual([
          expect.objectContaining({
            title: `${name} ${ending}`,
            tone,
            destination: { kind: 'request', type, requestId, poolId },
            ...(after === 'READY' ? { detail: POOL.name } : {}),
            ...(after === 'SETTLING' ? { detail: 'Waiting for venue settlement.' } : {}),
            ...(after === 'EXPIRED'
              ? {
                  detail:
                    type === 'swap'
                      ? 'Allocations remain locked. Review the request to reclaim them.'
                      : 'Allocations remain locked. Review the request to recover them.',
                }
              : {}),
          }),
        ]);
      }
      expect(activityNotificationsBetween([request('SETTLED')], [request('SETTLED')])).toEqual([]);
    },
  );

  it('announces recovery and release only once their final status confirms it', () => {
    const before: TaggedRequest[] = [
      { type: 'swap', request: swap({ status: 'WITHDRAWING' }) },
      { type: 'deposit', request: deposit({ status: 'RECOVERING' }) },
      { type: 'withdraw', request: withdrawal({ status: 'CANCELLING' }) },
    ];
    const unknown: TaggedRequest[] = [
      { type: 'swap', request: swap({ status: 'WITHDRAWAL_UNRESOLVED' }) },
      { type: 'deposit', request: deposit({ status: 'RECOVERY_UNRESOLVED' }) },
      before[2]!,
    ];
    expect(activityNotificationsBetween(before, unknown).map((notice) => notice.tone)).toEqual(['warning', 'warning']);
    const final: TaggedRequest[] = [
      { type: 'swap', request: swap({ status: 'WITHDRAWN' }) },
      { type: 'deposit', request: deposit({ status: 'RECOVERED' }) },
      { type: 'withdraw', request: withdrawal({ status: 'CANCELLED' }) },
    ];
    expect(activityNotificationsBetween(unknown, final).map((notice) => notice.title)).toEqual([
      'Withdrawal cancelled',
      'Deposit recovery confirmed',
      'Swap reclaimed',
    ]);
  });

  it('keeps faucet unknown outcomes separate from rejected attempts and completed claims', () => {
    const sent: FaucetResult = { ...AVAILABLE, preparationId: 'prep-faucet', status: 'SUBMITTING' };
    const unknown: FaucetResult = {
      ...sent,
      status: 'UNRESOLVED',
      errorCode: 'CLAIM_UNRESOLVED',
      error: 'Checking the ledger',
    };
    expect(faucetNotificationsBetween(AVAILABLE, sent)[0]?.title).toBe('Faucet request sent');
    expect(faucetNotificationsBetween(sent, unknown)[0]).toMatchObject({
      title: 'Faucet outcome unknown',
      tone: 'warning',
    });
    expect(
      faucetNotificationsBetween(unknown, { ...AVAILABLE, error: 'Checking grant', errorCode: 'GRANT_UNRESOLVED' }),
    ).toEqual([]);
    const rejected = { ...AVAILABLE, errorCode: 'CLAIM_REJECTED', error: 'Previous claim did not commit' };
    expect(faucetNotificationsBetween(unknown, rejected)[0]).toMatchObject({
      title: 'Faucet claim needs attention',
      tone: 'error',
    });
    expect(faucetNotificationsBetween(rejected, rejected)).toEqual([]);
    expect(faucetNotificationsBetween(unknown, { ...AVAILABLE, status: 'COMPLETED' })[0]).toMatchObject({
      title: 'Faucet claim confirmed',
      tone: 'success',
    });
  });

  it('announces a new completed claim even when the previous observed claim was also complete', () => {
    const first: FaucetResult = {
      ...AVAILABLE,
      status: 'COMPLETED',
      claimId: 'claim-1',
      preparationId: 'prep-1',
      updateId: 'update-1',
    };
    const second: FaucetResult = { ...first, claimId: 'claim-2', preparationId: 'prep-2', updateId: 'update-2' };
    const notice = faucetNotificationsBetween(first, second);
    expect(notice).toEqual([
      expect.objectContaining({ id: 'faucet:claim-2:COMPLETED', title: 'Faucet claim confirmed', tone: 'success' }),
    ]);
    expect(faucetNotificationsBetween(second, { ...second })).toEqual([]);
    expect(faucetNotificationsBetween(null, second)).toEqual([]);
  });

  it.each(['SUBMITTING', 'UNRESOLVED'] as const)('distinguishes a %s grant from a signed claim', (status) => {
    const grant: FaucetResult = { ...AVAILABLE, status, claimId: 'claim-faucet-1', preparationId: null };
    const preparing = faucetNotificationsBetween(AVAILABLE, grant);
    expect(preparing[0]).toMatchObject({ title: 'Preparing test tokens' });
    expect(preparing[0]?.id).toContain(':GRANT:');
    expect(faucetNotificationsBetween(grant, { ...grant })).toEqual([]);
    const signed = { ...grant, preparationId: 'prep-faucet-1' };
    const sent = faucetNotificationsBetween(grant, signed);
    expect(sent[0]).toMatchObject({
      title: status === 'SUBMITTING' ? 'Faucet request sent' : 'Faucet outcome unknown',
    });
    expect(sent[0]?.id).toContain(':CLAIM:');
  });

  it('announces pool access requests, grants, rejections and failed approvals', () => {
    type RequestStatus = NonNullable<PoolAccessStatus['request']>['status'];
    const view = (hasAccess: boolean, status?: RequestStatus, error?: string, requestId = 'access-1') => ({
      pools: [POOL_SUMMARY],
      access: [
        {
          poolId: POOL_ID,
          hasAccess,
          request: status
            ? {
                id: requestId,
                poolId: POOL_ID,
                trader: TRADER.partyId!,
                displayName: TRADER.displayName,
                status,
                createdAt: '2026-10-07T12:00:00Z',
                updatedAt: '2026-10-07T12:00:00Z',
                ...(error ? { error } : {}),
              }
            : null,
        },
      ],
    });
    expect(poolAccessNotificationsBetween(view(false), view(false, 'PENDING'))).toEqual([
      expect.objectContaining({ title: 'Pool access requested', destination: 'trader-pools' }),
    ]);
    expect(poolAccessNotificationsBetween(view(false, 'PENDING'), view(false, 'APPROVING'))).toEqual([]);
    expect(poolAccessNotificationsBetween(view(false, 'PENDING'), view(false, 'REJECTED'))[0]).toMatchObject({
      title: 'Pool access rejected',
      detail: POOL_SUMMARY.name,
      tone: 'warning',
    });
    expect(
      poolAccessNotificationsBetween(view(false, 'APPROVING'), view(false, 'FAILED', 'Ledger unavailable'))[0],
    ).toMatchObject({ title: 'Pool access approval failed', detail: 'Ledger unavailable', tone: 'error' });
    expect(poolAccessNotificationsBetween(view(false, 'APPROVING'), view(true, 'APPROVED'))).toEqual([
      expect.objectContaining({ title: 'Pool access granted', detail: POOL_SUMMARY.name, tone: 'success' }),
    ]);
    expect(poolAccessNotificationsBetween(view(true, 'APPROVED'), view(true, 'APPROVED'))).toEqual([]);
    const firstGrant = poolAccessNotificationsBetween(view(false, 'APPROVING'), view(true, 'APPROVED'));
    const nextGrant = poolAccessNotificationsBetween(
      view(false, 'APPROVING', undefined, 'access-2'),
      view(true, 'APPROVED', undefined, 'access-2'),
    );
    expect(nextGrant[0]?.title).toBe('Pool access granted');
    expect(nextGrant[0]?.id).not.toBe(firstGrant[0]?.id);
    expect(
      poolAccessNotificationsBetween(
        view(true, 'APPROVED', undefined, 'access-2'),
        view(true, 'APPROVED', undefined, 'access-2'),
      ),
    ).toEqual([]);
  });

  it('reports incomplete pool decisions as attention and later recovery as completion', () => {
    const pending = proposal({ status: 'CREATED', decisionPending: true });
    const failed = { ...pending, decisionPending: false, error: 'Settlement permission refused' };
    expect(poolNotificationsBetween([proposal()], [pending]).map((notice) => notice.title)).toEqual([
      `${POOL.name} decision pending`,
    ]);
    expect(poolNotificationsBetween([pending], [failed])[0]?.title).toBe(`${POOL.name} acceptance needs attention`);
    expect(poolNotificationsBetween([failed], [{ ...failed, error: null }])[0]).toMatchObject({
      title: `${POOL.name} created`,
      tone: 'success',
    });
    const decisionSubmitting = proposal({ status: 'SUBMITTING', decisionPending: true });
    expect(poolNotificationsBetween([proposal()], [decisionSubmitting], true).map((notice) => notice.title)).toEqual([
      `${POOL.name} decision pending`,
    ]);
    const decisionRefused = proposal({ error: 'Decision rejected' });
    expect(
      poolNotificationsBetween([decisionSubmitting], [decisionRefused], true).map((notice) => notice.title),
    ).toEqual([`${POOL.name} decision failed`]);
  });

  it('catches proposals that confirm or finish between background observations', () => {
    expect(poolNotificationsBetween([], [proposal()])[0]).toMatchObject({
      title: `${POOL.name} proposal confirmed`,
      detail: 'Waiting for the DVV decision.',
    });
    expect(poolNotificationsBetween([], [proposal({ status: 'CREATED', poolId: POOL.poolId })])[0]).toMatchObject({
      title: `${POOL.name} created`,
      tone: 'success',
      contract: { label: 'Pool contract', value: POOL.poolId },
    });
  });

  it('distinguishes proposal creation from withdrawing its existing contract', () => {
    const sent = proposal({ status: 'SUBMITTING', proposalCid: null });
    const unknown = { ...sent, status: 'UNRESOLVED' as const, updatedAt: '2026-10-06T12:00:01Z' };
    expect(poolNotificationsBetween([], [sent])[0]?.title).toBe(`${POOL.name} proposal sent`);
    const creationUnknown = poolNotificationsBetween([sent], [unknown])[0];
    expect(creationUnknown?.title).toBe(`${POOL.name} proposal outcome unknown`);
    expect(poolNotificationsBetween([unknown], [{ ...unknown, updatedAt: '2026-10-06T12:00:01.500Z' }])).toEqual([]);
    expect(poolNotificationsBetween([unknown], [proposal()])[0]?.title).toBe(`${POOL.name} proposal confirmed`);
    expect(poolNotificationsBetween([unknown], [proposal()], true)[0]?.title).toBe('New pool proposal');
    const withdrawing = proposal({ status: 'SUBMITTING', updatedAt: '2026-10-06T12:00:02Z' });
    expect(poolNotificationsBetween([withdrawing], [{ ...withdrawing }])).toEqual([]);
    const withdrawalUnknown = poolNotificationsBetween(
      [withdrawing],
      [{ ...withdrawing, status: 'UNRESOLVED', updatedAt: '2026-10-06T12:00:03Z' }],
    )[0];
    expect(withdrawalUnknown?.title).toBe(`${POOL.name} withdrawal outcome unknown`);
    expect(withdrawalUnknown?.id).not.toBe(creationUnknown?.id);
  });

  it('reports batch confirmation separately from dispatch and unknown ledger outcomes', () => {
    const sent = settlement({ status: 'SUBMITTING', after: null });
    const unknown = { ...sent, status: 'UNRESOLVED' as const };
    expect(settlementNotificationsBetween([], [sent])[0]?.title).toBe('Settlement sent');
    expect(settlementNotificationsBetween([sent], [unknown])[0]).toMatchObject({
      title: 'Settlement outcome unknown',
      tone: 'warning',
    });
    expect(settlementNotificationsBetween([unknown], [settlement()])[0]).toMatchObject({
      title: 'Settlement confirmed',
      tone: 'success',
      destination: { kind: 'settlement', poolId: POOL_ID },
    });
    expect(
      settlementNotificationsBetween(
        [unknown],
        [{ ...sent, status: 'REJECTED', error: 'Ledger refused the batch' }],
      )[0],
    ).toMatchObject({ title: 'Settlement rejected', detail: 'Ledger refused the batch', tone: 'error' });
  });

  it('announces the activated pool operator with a known name or its party identifier', () => {
    const successor = 'next::1220next';
    const accepted = succession({
      proposal: null,
      currentOperator: successor,
      delegated: true,
      operatorReady: false,
      lastDecision: {
        proposalId: 'handover-1',
        previousOperator: GOVERNANCE.activeOperator,
        successor,
        actor: successor,
        action: 'accept',
        decidedAt: '2026-10-07T12:00:00Z',
      },
    });
    const previous = { ...GOVERNANCE, pools: [accepted] };
    const changed = { ...previous, pools: [{ ...accepted, operatorReady: true }] };
    const named = successionNotificationsBetween(previous, {
      ...changed,
      candidates: [{ partyId: successor, displayName: 'New Pool Operations' }],
    });
    expect(named).toEqual([
      expect.objectContaining({
        title: `${POOL.name} operator activated`,
        detail: 'New Pool Operations',
        tone: 'success',
        destination: 'active-pools',
      }),
    ]);
    const unnamed = successionNotificationsBetween(previous, changed);
    expect(unnamed[0]).toMatchObject({
      title: `${POOL.name} operator activated`,
      contract: { label: 'Operator Party ID', value: successor },
    });
    expect(unnamed[0]?.id).toBe(named[0]?.id);
    expect(successionNotificationsBetween(changed, changed)).toEqual([]);
  });

  it.each(['accept', 'reject', 'withdraw'] as const)(
    'uses actual succession %s decisions and preserves older decision history',
    (action) => {
      const pending = succession();
      const decision = { ...pending.proposal!, action, actor: 'next::1220next', decidedAt: '2026-10-06T12:30:00Z' };
      const result = succession({
        proposal: null,
        lastDecision: decision,
        delegated: action === 'accept',
        operatorChangePending: action === 'accept',
      });
      const venue = (pool: GovernancePool): GovernanceStatus => ({ ...GOVERNANCE, pools: [pool] });
      expect(successionNotificationsBetween(venue(pending), venue(result))[0]?.title).toBe(
        `${POOL.name} succession ${action === 'accept' ? 'accepted' : action === 'reject' ? 'rejected' : 'withdrawn'}`,
      );
      expect(successionNotificationsBetween(venue(result), venue(result))).toEqual([]);
      const newer = { ...result, proposal: { ...pending.proposal!, proposalId: 'succession-2' } };
      expect(successionNotificationsBetween(venue(newer), venue(result))).toEqual([]);
      if (action === 'accept') {
        expect(
          successionNotificationsBetween(venue(result), venue({ ...result, operatorChangePending: false }))[0]?.title,
        ).toBe(`${POOL.name} succession ready`);
      }
    },
  );
});
