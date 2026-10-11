import { useCallback, useEffect, useRef, useState } from 'react';
import { PREPARING_TEST_TOKENS } from '../features/tokens/faucetMessages';
import type { TaggedRequest } from '@canton-dex/client';
import type { DexClient } from '../lib/api/port';
import {
  errorCode,
  type FaucetResult,
  type GovernanceStatus,
  type Onboarding,
  type PoolAccessRequest,
  type PoolAccessStatus,
  type PoolProposalRecord,
  type PoolSummary,
  type Settlement,
} from '../lib/api/types';
import { noticesBetween, onboardingQueueNoticesBetween } from '../features/onboarding/notices';
import { poolNoticesBetween } from '../features/pools/poolNotices';
import { liquidityFinished } from '../features/liquidity/terms';
import { signatureLapsed, swapFinished } from '../features/swap/terms';
import { useDemoApi, useDexClient, useSession } from './runtime';
import { useAsync, type AsyncResult } from './useAsync';
import type { Section } from './workspaceLocation';
import {
  useNotificationPublish,
  useNotificationRetention,
  useNotifications,
  type EventNotice,
  type NotificationDestination,
  type NotificationInput,
} from './notifications';

function notification(notice: EventNotice, prefix: string, destination: NotificationDestination): NotificationInput {
  const { kind, ...content } = notice;
  return { ...content, id: `${prefix}:${kind}`, destination };
}

function useObserved<T>(
  data: T | undefined,
  compare: (previous: T, current: T) => NotificationInput[],
  onFirst?: (current: T) => NotificationInput[],
) {
  const previous = useRef<T | undefined>(undefined);
  const publish = useNotificationPublish();
  useEffect(() => {
    if (data === undefined) {
      previous.current = undefined;
      return;
    }
    if (previous.current !== undefined) publish(compare(previous.current, data));
    else if (onFirst) publish(onFirst(data));
    previous.current = data;
  }, [data, compare, onFirst, publish]);
}

/** An action requests a fresh observation without discarding the source's baseline. */
function useSource<T>(run: (signal: AbortSignal) => Promise<T>, deps: readonly unknown[]) {
  const result = useAsync(run, deps, { pollWhile: () => true, intervalMs: 10_000, retryInitialError: true });
  const { revision } = useNotifications();
  const observedRevision = useRef(revision);
  useEffect(() => {
    if (observedRevision.current === revision) return;
    observedRevision.current = revision;
    result.reload();
  }, [revision, result.reload]);
  return result;
}

export function onboardingNotificationsBetween(
  previous: Onboarding | null,
  current: Onboarding | null,
): NotificationInput[] {
  return noticesBetween(previous, current).map((notice) => notification(notice, 'onboarding', 'trader-onboarding'));
}

export function onboardingQueueNotificationsBetween(
  previous: readonly Onboarding[],
  current: readonly Onboarding[],
): NotificationInput[] {
  return onboardingQueueNoticesBetween(previous, current).map((notice) =>
    notification(notice, 'onboarding', 'operator-onboardings'),
  );
}

const onboardingQueueInitial = (current: readonly Onboarding[]) =>
  onboardingQueueNotificationsBetween(
    [],
    current.filter((request) => request.review === null),
  );

export function accessRequestNotificationsBetween(
  previous: readonly PoolAccessRequest[],
  current: readonly PoolAccessRequest[],
): NotificationInput[] {
  const before = new Map(previous.map((request) => [request.id, request]));
  return [...current].reverse().flatMap((request): NotificationInput[] => {
    const was = before.get(request.id);
    if (was?.status === request.status || (!was && request.status !== 'PENDING')) return [];
    const shared = {
      id: `access-request:${request.id}:${request.status}`,
      detail: request.displayName,
      destination: 'operator-access' as const,
    };
    switch (request.status) {
      case 'PENDING':
        return [{ ...shared, title: 'Pool access awaiting review' }];
      case 'APPROVING':
        return [{ ...shared, title: 'Pool access approval sent' }];
      case 'APPROVED':
        return [{ ...shared, title: 'Pool access approved', tone: 'success' }];
      case 'REJECTED':
        return [{ ...shared, title: 'Pool access rejected', tone: 'warning' }];
      case 'FAILED':
        return [
          {
            ...shared,
            title: 'Pool access approval failed',
            detail: request.error ?? request.displayName,
            tone: 'error',
          },
        ];
    }
  });
}

const accessRequestsInitial = (current: readonly PoolAccessRequest[]) => accessRequestNotificationsBetween([], current);

function requestKey(item: TaggedRequest): string {
  return `${item.type}:${item.type === 'swap' ? item.request.swapId : item.request.requestId}`;
}

function requestFinished(item: TaggedRequest): boolean {
  if (item.type === 'swap') return swapFinished(item.request) || signatureLapsed(item.request);
  return (
    liquidityFinished(item.request) ||
    (item.request.status === 'PREPARED' && Date.parse(item.request.terms.settlementDeadline) <= Date.now())
  );
}

/** API timestamps are UTC; pad their variable-length fractions before comparing snapshots. */
function instantKey(value: string): string {
  const [seconds, fraction = ''] = value.slice(0, -1).split('.');
  return `${seconds}.${fraction.padEnd(9, '0')}Z`;
}

function requestNotice(item: TaggedRequest): EventNotice | null {
  const request = item.request;
  const name = item.type === 'swap' ? 'Swap' : item.type === 'deposit' ? 'Deposit' : 'Withdrawal';
  const poolName = item.type === 'swap' ? item.request.poolName : item.request.terms.poolName;
  const kind = `${requestKey(item)}:${request.status}:${request.updatedAt}`;
  const notice = (title: string, tone: EventNotice['tone'], detail = poolName): EventNotice => ({
    kind,
    title: `${name} ${title}`,
    tone,
    detail,
  });
  switch (request.status) {
    case 'PREPARED':
      return null;
    case 'SUBMITTING':
      return notice('sent', 'info', 'Waiting for ledger confirmation.');
    case 'UNRESOLVED':
      return notice(
        'outcome unknown',
        'warning',
        'The venue is checking the ledger. The request is not confirmed yet.',
      );
    case 'READY':
      return notice('queued', 'success');
    case 'BLOCKED':
      return notice('blocked', 'warning', request.error ?? 'The request cannot settle at the current pool state.');
    case 'SETTLING':
      return notice('settling', 'info', 'Waiting for venue settlement.');
    case 'SETTLED':
      return notice('settled', 'success');
    case 'EXPIRED':
      return notice(
        'expired',
        'warning',
        item.type === 'swap'
          ? 'Allocations remain locked. Review the request to reclaim them.'
          : 'Allocations remain locked. Review the request to recover them.',
      );
    case 'WITHDRAWING':
      return notice('reclaim sent', 'info', 'Waiting for allocation release to be confirmed.');
    case 'RECOVERING':
      return notice('recovery sent', 'info', 'Waiting for recovery to be confirmed.');
    case 'WITHDRAWAL_UNRESOLVED':
      return notice('reclaim outcome unknown', 'warning', 'Allocation release is not confirmed yet.');
    case 'RECOVERY_UNRESOLVED':
      return notice('recovery outcome unknown', 'warning', 'Recovery is not confirmed yet.');
    case 'WITHDRAWN':
      return notice('reclaimed', 'success', 'Allocation release is confirmed.');
    case 'RECOVERED':
      return notice('recovery confirmed', 'success');
    case 'FAILED':
      return notice('failed', 'error', request.error ?? 'The ledger refused the request.');
    case 'CANCELLING':
      return notice('cancellation pending', 'warning', 'The venue is confirming allocation release.');
    case 'CANCELLED':
      return notice('cancelled', 'warning', request.error ?? 'Allocation release is confirmed.');
  }
}

export function activityNotificationsBetween(
  previous: readonly TaggedRequest[],
  current: readonly TaggedRequest[],
): NotificationInput[] {
  const before = new Map(previous.map((item) => [requestKey(item), item]));
  // Activity pages are newest first; publish receives the oldest change first.
  return [...current].reverse().flatMap((item) => {
    if (before.get(requestKey(item))?.request.status === item.request.status) return [];
    const notice = requestNotice(item);
    return notice
      ? [
          notification(notice, 'activity', {
            kind: 'request',
            type: item.type,
            requestId: item.type === 'swap' ? item.request.swapId : item.request.requestId,
            poolId: item.type === 'swap' ? item.request.poolId : item.request.terms.poolId,
          }),
        ]
      : [];
  });
}

const OUTSTANDING_BATCH_SIZE = 20;

/** Keep old unfinished records, limiting concurrent reads without dropping any. */
async function includeOutstanding<T>(
  items: readonly T[],
  known: readonly T[],
  key: (item: T) => string,
  finished: (item: T) => boolean,
  get: (item: T) => Promise<T>,
  signal: AbortSignal,
): Promise<T[]> {
  const present = new Set(items.map(key));
  const missing = known.filter((item) => !finished(item) && !present.has(key(item)));
  const result = [...items];
  for (let offset = 0; offset < missing.length; offset += OUTSTANDING_BATCH_SIZE) {
    signal.throwIfAborted();
    const batch = missing.slice(offset, offset + OUTSTANDING_BATCH_SIZE);
    const fetched = await Promise.allSettled(batch.map(get));
    signal.throwIfAborted();
    for (const [index, item] of fetched.entries()) {
      if (item.status === 'fulfilled') result.push(item.value);
      else if (errorCode(item.reason) !== 'NOT_FOUND') result.push(batch[index]!);
    }
  }
  return result;
}

export async function loadActivityUpdates(
  client: DexClient,
  known: readonly TaggedRequest[],
  signal: AbortSignal,
  initial = false,
  latestSeen?: string | null,
): Promise<TaggedRequest[]> {
  let page = await client.activity({ limit: 100 }, { signal });
  signal.throwIfAborted();
  const items = new Map(page.items.map((item) => [requestKey(item), item]));
  const cursors = new Set<string>();
  while (
    !initial &&
    latestSeen !== undefined &&
    page.nextCursor &&
    !page.items.some((item) => requestKey(item) === latestSeen)
  ) {
    if (cursors.has(page.nextCursor)) throw new Error('Activity pagination did not advance.');
    cursors.add(page.nextCursor);
    page = await client.activity({ limit: 100, cursor: page.nextCursor }, { signal });
    signal.throwIfAborted();
    for (const item of page.items) items.set(requestKey(item), item);
  }
  if (initial) {
    let cursor: string | undefined;
    do {
      const pending = await client.activity(
        { unfinished: true, limit: 100, ...(cursor ? { cursor } : {}) },
        { signal },
      );
      signal.throwIfAborted();
      for (const item of pending.items) {
        const present = items.get(requestKey(item));
        if (!present || instantKey(item.request.updatedAt) > instantKey(present.request.updatedAt))
          items.set(requestKey(item), item);
      }
      cursor = pending.nextCursor ?? undefined;
      if (cursor && cursors.has(cursor)) throw new Error('Activity pagination did not advance.');
      if (cursor) cursors.add(cursor);
    } while (cursor);
  }
  return includeOutstanding(
    [...items.values()],
    known,
    requestKey,
    requestFinished,
    async (item) => {
      switch (item.type) {
        case 'swap':
          return { type: 'swap', request: await client.swaps.get(item.request.swapId, { signal }) };
        case 'deposit':
          return { type: 'deposit', request: await client.lp.getDeposit(item.request.requestId, { signal }) };
        case 'withdraw':
          return { type: 'withdraw', request: await client.lp.getWithdrawal(item.request.requestId, { signal }) };
      }
    },
    signal,
  );
}

export function faucetNotificationsBetween(
  previous: FaucetResult | null,
  current: FaucetResult | null,
): NotificationInput[] {
  if (!previous || !current) return [];
  const shared = { destination: 'trader-faucet' as const };
  const identity = current.claimId ?? current.preparationId ?? current.updateId ?? 'available';
  const changedClaim = previous.claimId !== current.claimId;
  const changedPhase = (previous.preparationId === null) !== (current.preparationId === null);
  if (previous.status !== current.status || changedClaim || changedPhase) {
    if (current.status === 'COMPLETED')
      return [{ ...shared, id: `faucet:${identity}:COMPLETED`, title: 'Faucet claim confirmed', tone: 'success' }];
    if (current.status === 'SUBMITTING')
      return [
        {
          ...shared,
          id: `faucet:${identity}:${current.preparationId === null ? 'GRANT' : 'CLAIM'}:SUBMITTING`,
          title: current.preparationId === null ? PREPARING_TEST_TOKENS : 'Faucet request sent',
          detail:
            current.preparationId === null ? 'The venue is preparing your claim.' : 'Waiting for ledger confirmation.',
        },
      ];
    if (current.status === 'UNRESOLVED')
      return [
        {
          ...shared,
          id: `faucet:${identity}:${current.preparationId === null ? 'GRANT' : 'CLAIM'}:UNRESOLVED`,
          title: current.preparationId === null ? PREPARING_TEST_TOKENS : 'Faucet outcome unknown',
          detail:
            current.preparationId === null
              ? 'Waiting for the venue to prepare your claim.'
              : 'The venue is checking the ledger. The claim is not confirmed yet.',
          tone: 'warning',
        },
      ];
  }
  if (
    current.status !== 'UNRESOLVED' &&
    current.status !== 'COMPLETED' &&
    current.error &&
    (current.error !== previous.error || changedClaim) &&
    !current.errorCode?.endsWith('_UNRESOLVED')
  )
    return [
      {
        ...shared,
        id: `faucet:${identity}:failure:${current.errorCode ?? current.error}`,
        title: 'Faucet claim needs attention',
        detail: 'Review the faucet before trying again.',
        tone: 'error',
      },
    ];
  return [];
}

export interface PoolAccessView {
  access: readonly PoolAccessStatus[];
  pools: readonly PoolSummary[];
}

export function poolAccessNotificationsBetween(previous: PoolAccessView, current: PoolAccessView): NotificationInput[] {
  const before = new Map(previous.access.map((status) => [status.poolId, status]));
  const names = new Map([...previous.pools, ...current.pools].map((pool) => [pool.poolId, pool.name]));
  const destination = 'trader-pools' as const;
  return current.access.flatMap((status): NotificationInput[] => {
    const was = before.get(status.poolId);
    const detail = names.get(status.poolId) ?? status.poolId;
    if (status.hasAccess) {
      return was?.hasAccess
        ? []
        : [
            {
              id: `pool-access:${status.poolId}:${status.request?.id ?? 'initial'}:granted`,
              title: 'Pool access granted',
              detail,
              tone: 'success',
              destination,
            },
          ];
    }
    const request = status.request;
    if (!request || (was?.request?.id === request.id && was.request.status === request.status)) return [];
    const id = `pool-access:${status.poolId}:${request.id}:${request.status}`;
    switch (request.status) {
      case 'PENDING':
        return [
          { id, title: 'Pool access requested', detail: `${detail}. Waiting for the operator decision.`, destination },
        ];
      case 'REJECTED':
        return [{ id, title: 'Pool access rejected', detail, tone: 'warning', destination }];
      case 'FAILED':
        return [
          { id, title: 'Pool access approval failed', detail: request.error ?? detail, tone: 'error', destination },
        ];
      default:
        return [];
    }
  });
}

export function poolNotificationsBetween(
  previous: readonly PoolProposalRecord[],
  current: readonly PoolProposalRecord[],
  authority = false,
): NotificationInput[] {
  const destination = authority ? 'new-pool-proposals' : 'operator-pools';
  return poolNoticesBetween(previous, current, authority).map((notice) => notification(notice, 'pool', destination));
}

const operatorPoolsBetween = (previous: readonly PoolProposalRecord[], current: readonly PoolProposalRecord[]) =>
  poolNotificationsBetween(previous, current);
const authorityPoolsBetween = (previous: readonly PoolProposalRecord[], current: readonly PoolProposalRecord[]) =>
  poolNotificationsBetween(previous, current, true);

function settlementFinished(item: Settlement): boolean {
  return ['CONFIRMED', 'REJECTED', 'CANCELLED'].includes(item.status);
}

export function settlementNotificationsBetween(
  previous: readonly Settlement[],
  current: readonly Settlement[],
): NotificationInput[] {
  const before = new Map(previous.map((item) => [item.settlementId, item]));
  // Settlement batches are also newest first.
  return [...current].reverse().flatMap((item) => {
    if (before.get(item.settlementId)?.status === item.status || item.status === 'PREPARING') return [];
    const shared = {
      id: `settlement:${item.settlementId}:${item.status}`,
      destination: { kind: 'settlement' as const, poolId: item.poolId },
    };
    switch (item.status) {
      case 'SUBMITTING':
        return [{ ...shared, title: 'Settlement sent', detail: 'Waiting for ledger confirmation.' }];
      case 'UNRESOLVED':
        return [
          {
            ...shared,
            title: 'Settlement outcome unknown',
            detail: 'The venue is checking the ledger. No fill is confirmed yet.',
            tone: 'warning' as const,
          },
        ];
      case 'CONFIRMED':
        return [
          {
            ...shared,
            title: 'Settlement confirmed',
            detail: `${item.requests.length} request${item.requests.length === 1 ? '' : 's'} settled.`,
            tone: 'success' as const,
          },
        ];
      case 'REJECTED':
        return [
          {
            ...shared,
            title: 'Settlement rejected',
            detail: item.error ?? 'No request in this batch was filled.',
            tone: 'error' as const,
          },
        ];
      case 'CANCELLED':
        return [
          {
            ...shared,
            title: 'Settlement cancelled',
            detail: item.error ?? 'This batch did not settle.',
            tone: 'warning' as const,
          },
        ];
    }
  });
}

export function successionNotificationsBetween(
  previous: GovernanceStatus,
  current: GovernanceStatus,
): NotificationInput[] {
  const before = new Map(previous.pools.map((pool) => [pool.poolId, pool]));
  const fresh: NotificationInput[] = [];
  for (const pool of current.pools) {
    const was = before.get(pool.poolId);
    if (pool.proposal && was?.proposal?.proposalId !== pool.proposal.proposalId)
      fresh.push({
        id: `succession:${pool.poolId}:${pool.proposal.proposalId}:proposed`,
        title: `${pool.name} succession proposed`,
        destination: 'active-pools',
      });
    const decision = pool.lastDecision;
    if (
      decision &&
      (was?.lastDecision?.proposalId !== decision.proposalId || was?.lastDecision?.action !== decision.action)
    )
      fresh.push({
        id: `succession:${pool.poolId}:${decision.proposalId}:${decision.action}`,
        title: `${pool.name} succession ${decision.action === 'accept' ? 'accepted' : decision.action === 'reject' ? 'rejected' : 'withdrawn'}`,
        detail:
          decision.action === 'accept' && pool.operatorChangePending
            ? 'Previous requests still await release.'
            : undefined,
        tone: decision.action === 'accept' ? 'success' : 'warning',
        destination: 'active-pools',
      });
    if (
      decision?.action === 'accept' &&
      was &&
      pool.operatorReady &&
      (!was.operatorReady || was.currentOperator !== pool.currentOperator)
    ) {
      const operator = current.candidates.find((candidate) => candidate.partyId === pool.currentOperator);
      fresh.push({
        id: `succession:${pool.poolId}:${decision.proposalId}:activated`,
        title: `${pool.name} operator activated`,
        ...(operator
          ? { detail: operator.displayName }
          : { contract: { label: 'Operator Party ID', value: pool.currentOperator } }),
        tone: 'success',
        destination: 'active-pools',
      });
    }
    if (was?.operatorChangePending && !pool.operatorChangePending && pool.delegated)
      fresh.push({
        id: `succession:${pool.poolId}:${decision?.proposalId ?? pool.currentOperator}:released`,
        title: `${pool.name} succession ready`,
        detail: 'Previous requests have been released and delegation is granted.',
        tone: 'success',
        destination: 'active-pools',
      });
  }
  return fresh;
}

/** Keep invitations and unfinished accepted successions reachable across login and history changes. */
function successorNotificationsBetween(
  previous: GovernanceStatus | undefined,
  current: GovernanceStatus,
  partyId: string | undefined,
) {
  const notices: NotificationInput[] = [];
  const retainedIds: string[] = [];
  if (!partyId) return { notices, retainedIds };
  const before = new Map(previous?.pools.map((pool) => [pool.poolId, pool]));
  const destination = 'succession-invitation' as const;
  for (const pool of current.pools) {
    const was = before.get(pool.poolId);
    if (pool.proposal?.successor === partyId) {
      const id = `succession:${pool.poolId}:${pool.proposal.proposalId}:invitation`;
      retainedIds.push(id);
      notices.push({
        id,
        title: `${pool.name} succession invitation`,
        detail: 'The DVV nominated you to operate this pool. Review the invitation to accept or decline.',
        destination,
      });
    }
    const decision = pool.lastDecision;
    if (decision?.successor !== partyId) continue;
    // A later proposal revokes delegation, so it must not revive an older acceptance.
    const inProgress =
      decision.action === 'accept' &&
      pool.currentOperator === partyId &&
      pool.delegated &&
      (!pool.operatorReady || pool.operatorChangePending);
    const id = `succession:${pool.poolId}:${decision.proposalId}:${decision.action}`;
    if (inProgress) retainedIds.push(id);
    if (!previous && !inProgress) continue;
    if (
      inProgress ||
      was?.lastDecision?.proposalId !== decision.proposalId ||
      was?.lastDecision?.action !== decision.action
    )
      notices.push({
        id,
        title: `${pool.name} succession ${decision.action === 'accept' ? 'accepted' : decision.action === 'reject' ? 'declined' : 'withdrawn'}`,
        detail:
          decision.action === 'accept' && pool.operatorChangePending
            ? 'Previous requests still await release.'
            : undefined,
        tone: decision.action === 'accept' ? 'success' : 'warning',
        destination,
      });
    if (
      decision.action === 'accept' &&
      pool.currentOperator === partyId &&
      was &&
      !was.operatorReady &&
      pool.operatorReady
    )
      notices.push({
        id: `succession:${pool.poolId}:${decision.proposalId}:activated`,
        title: `${pool.name} operator activated`,
        tone: 'success',
        destination,
      });
    if (
      decision.action === 'accept' &&
      pool.currentOperator === partyId &&
      was?.operatorChangePending &&
      !pool.operatorChangePending &&
      pool.delegated
    )
      notices.push({
        id: `succession:${pool.poolId}:${decision.proposalId}:released`,
        title: `${pool.name} succession ready`,
        detail: 'Previous requests have been released and delegation is granted.',
        tone: 'success',
        destination,
      });
  }
  return { notices, retainedIds };
}

function TraderEvents({ activity, faucet }: { activity: boolean; faucet: boolean }) {
  const client = useDexClient();
  const { current } = useSession();
  const [faucetAbsent, setFaucetAbsent] = useState(false);
  const onboarding = useSource((signal) => client.onboarding.mine({ signal }), [client]);
  useObserved(onboarding.data, onboardingNotificationsBetween);
  const partyConfirmed = onboarding.data?.party?.confirmed === true;
  return (
    <>
      {partyConfirmed ? <PoolAccessEvents /> : null}
      {activity && (partyConfirmed || current?.partyId) ? <ActivityEvents /> : null}
      {faucet && partyConfirmed && !faucetAbsent ? <FaucetEvents onUnavailable={() => setFaucetAbsent(true)} /> : null}
    </>
  );
}

function PoolAccessEvents() {
  const client = useDexClient();
  const result = useSource(
    async (signal): Promise<PoolAccessView> => {
      const [access, pools] = await Promise.all([client.pools.access({ signal }), client.pools.list({ signal })]);
      return { access, pools };
    },
    [client],
  );
  useObserved(result.data, poolAccessNotificationsBetween);
  return null;
}

function ActivityEvents() {
  const client = useDexClient();
  const outstanding = useRef<readonly TaggedRequest[]>([]);
  const initialized = useRef(false);
  const latestSeen = useRef<string | null | undefined>(undefined);
  const result = useSource(
    (signal) => loadActivityUpdates(client, outstanding.current, signal, !initialized.current, latestSeen.current),
    [client],
  );
  useObserved(result.data, activityNotificationsBetween);
  useEffect(() => {
    if (result.data) {
      initialized.current = true;
      latestSeen.current = result.data[0] ? requestKey(result.data[0]) : null;
      outstanding.current = result.data.filter((item) => !requestFinished(item));
    }
  }, [result.data]);
  return null;
}

function FaucetEvents({ onUnavailable }: { onUnavailable: () => void }) {
  const client = useDexClient();
  const [instance] = useState(() => crypto.randomUUID());
  // A rejected claim may be retried under the same claim identity.
  const occurrence = useRef(0);
  const compare = useCallback(
    (previous: FaucetResult | null, current: FaucetResult | null) =>
      faucetNotificationsBetween(previous, current).map((notice) => ({
        ...notice,
        id: `${notice.id}:${instance}:${++occurrence.current}`,
      })),
    [instance],
  );
  const result = useSource((signal) => client.tokens.faucetStatus(undefined, { signal }), [client]);
  useEffect(() => {
    if (errorCode(result.error) === 'NOT_FOUND') onUnavailable();
  }, [result.error, onUnavailable]);
  useObserved(result.data, compare);
  return null;
}

function OperatorOnboardingEvents() {
  const client = useDexClient();
  const result = useSource((signal) => client.admin.listOnboardings({ signal }), [client]);
  useObserved(result.data, onboardingQueueNotificationsBetween, onboardingQueueInitial);
  return null;
}

function OperatorAccessEvents() {
  const client = useDexClient();
  const result = useSource((signal) => client.governance.listAccessRequests({ signal }), [client]);
  useObserved(result.data, accessRequestNotificationsBetween, accessRequestsInitial);
  return null;
}

function PoolEvents({ authority }: { authority: boolean }) {
  const client = useDexClient();
  const result = useSource(
    (signal) =>
      authority ? client.governance.listPoolProposals({ signal }) : client.admin.listPoolProposals({ signal }),
    [client, authority],
  );
  useObserved(result.data, authority ? authorityPoolsBetween : operatorPoolsBetween);
  return null;
}

function SettlementEvents() {
  const client = useDexClient();
  const outstanding = useRef<readonly Settlement[]>([]);
  const result = useSource(
    async (signal) => {
      const items = await client.admin.settlements.list(undefined, { signal });
      signal.throwIfAborted();
      return includeOutstanding(
        items,
        outstanding.current,
        (item) => item.settlementId,
        settlementFinished,
        (item) => client.admin.settlements.get(item.settlementId, { signal }),
        signal,
      );
    },
    [client],
  );
  useObserved(result.data, settlementNotificationsBetween);
  useEffect(() => {
    if (result.data) outstanding.current = result.data.filter((item) => !settlementFinished(item));
  }, [result.data]);
  return null;
}

function SuccessionEvents({ governance }: { governance: AsyncResult<GovernanceStatus> }) {
  useObserved(governance.data, successionNotificationsBetween);
  return null;
}

function SuccessorEvents({
  governance,
  partyId,
}: {
  governance: AsyncResult<GovernanceStatus>;
  partyId: string | undefined;
}) {
  const previous = useRef<GovernanceStatus | undefined>(undefined);
  const publish = useNotificationPublish();
  const retain = useNotificationRetention();
  useEffect(() => {
    if (!governance.data) return;
    const { notices, retainedIds } = successorNotificationsBetween(previous.current, governance.data, partyId);
    retain(retainedIds);
    publish(notices);
    previous.current = governance.data;
  }, [governance.data, partyId, publish, retain]);
  useEffect(() => () => retain([]), [retain]);
  return null;
}

/** The session provider remounts these sources whenever the account, role or client changes. */
export function NotificationEvents({
  governance,
  sections,
}: {
  governance: AsyncResult<GovernanceStatus>;
  sections: readonly Section[];
}) {
  const demo = useDemoApi();
  const { current } = useSession();
  return (
    <>
      {sections.includes('trader-onboarding') ? (
        <TraderEvents
          activity={!demo && (sections.includes('trader-swap') || sections.includes('trader-liquidity'))}
          faucet={!demo && sections.includes('trader-faucet')}
        />
      ) : null}
      {current?.role === 'OPERATOR' && sections.includes('operator-onboardings') ? <OperatorOnboardingEvents /> : null}
      {current?.role === 'OPERATOR' && sections.includes('operator-access') ? <OperatorAccessEvents /> : null}
      {!demo && sections.includes('operator-pools') ? <PoolEvents authority={false} /> : null}
      {!demo && sections.includes('operator-settlement') ? <SettlementEvents /> : null}
      {!demo && sections.includes('new-pool-proposals') ? <PoolEvents authority /> : null}
      {!demo && current?.role === 'DVV' && sections.includes('active-pools') ? (
        <SuccessionEvents governance={governance} />
      ) : null}
      {!demo && current?.role === 'OPERATOR' ? (
        <SuccessorEvents key={current.partyId} governance={governance} partyId={current.partyId ?? undefined} />
      ) : null}
    </>
  );
}
