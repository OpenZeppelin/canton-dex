import { useEffect, useRef, useState } from 'react';
import { useAsync, useLive, type AsyncResult } from '../../app/useAsync';
import { pollingInterval } from '../../app/polling';
import type {
  LiquidityActivity,
  LiquidityActivityQuery,
  LiquidityRequest,
  SubmitSignatureInput,
} from '../../lib/api/types';
import { refusedBeforeDispatch } from './TicketNotices';
import { hasOutstanding, hasPendingLiquidityOperation, liquidityFinished, resolved } from './terms';

const PAGE_SIZE = 20;

export interface RequestHistory<R extends LiquidityRequest> {
  activity: AsyncResult<LiquidityActivity<R>>;
  selectedId?: string;
  selected?: AsyncResult<R>;
  /** A sent request whose submission is not yet known to have taken effect. */
  recovering: string | undefined;
  /** Hands a sent request to the history, which reads its first page until the request resolves. */
  dispatched: (requestId: string | undefined) => void;
  recoverySubmissions: Readonly<Record<string, { input: SubmitSignatureInput; pending: boolean }>>;
  /** Retries an uncertain recovery with its existing signature. */
  submitRecovery: (requestId: string, input: SubmitSignatureInput) => Promise<R | undefined>;
  olderCursor: string | undefined;
  canShowNewer: boolean;
  showOlder: (cursor: string) => void;
  showNewer: () => void;
}

/**
 * One kind of liquidity request, paged, since funds stay recoverable however
 * old a request is. An uncertain recovery keeps its signed input for a retry
 * across activity tabs, while the venue's status is read again.
 */
export function useRequestHistory<R extends LiquidityRequest>(
  load: (query: LiquidityActivityQuery, signal: AbortSignal) => Promise<LiquidityActivity<R>>,
  deps: readonly unknown[],
  selection: {
    requestId?: string;
    get: (requestId: string, signal: AbortSignal) => Promise<R>;
  },
  submitRecovery: (requestId: string, input: SubmitSignatureInput) => Promise<R>,
): RequestHistory<R> {
  const live = useLive();
  const [trail, setTrail] = useState<readonly string[]>([]);
  const [recovering, setRecovering] = useState<string>();
  const recoveringRef = useRef(recovering);
  recoveringRef.current = recovering;
  const [recoverySubmissions, setRecoverySubmissions] = useState<RequestHistory<R>['recoverySubmissions']>({});
  const recoverySubmissionsRef = useRef(recoverySubmissions);

  function rememberRecovery(next: RequestHistory<R>['recoverySubmissions']) {
    recoverySubmissionsRef.current = next;
    setRecoverySubmissions(next);
  }

  useEffect(() => {
    rememberRecovery({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps]);

  function hasPendingOperation(request: R | undefined, requestId = request?.requestId): boolean {
    if (hasPendingLiquidityOperation(request)) return true;
    if (requestId === undefined || (request !== undefined && liquidityFinished(request))) return false;
    // An old EXPIRED read cannot disprove a recovery whose reply was lost.
    return (
      recoverySubmissionsRef.current[requestId] !== undefined ||
      (recoveringRef.current === requestId && (request === undefined || request.status === 'PREPARED'))
    );
  }

  const cursor = trail.at(-1);
  const selected = useAsync((signal) => selection.get(selection.requestId!, signal), [...deps, selection.requestId], {
    enabled: selection.requestId !== undefined,
    pollWhile: (request) => !liquidityFinished(request),
    intervalMs: (request) => pollingInterval(hasPendingOperation(request, selection.requestId)),
  });
  const activity = useAsync((signal) => load({ limit: PAGE_SIZE, cursor }, signal), [...deps, cursor], {
    pollWhile: (page) => hasOutstanding(page) || !resolved(page, recoveringRef.current),
    intervalMs: (page) =>
      pollingInterval(
        (page?.items.some((request) => hasPendingOperation(request)) ?? false) ||
          !resolved(page, recoveringRef.current),
      ),
  });

  useEffect(() => {
    if (recovering !== undefined && resolved(activity.data, recovering)) setRecovering(undefined);
  }, [activity.data, recovering]);

  return {
    activity,
    selectedId: selection.requestId,
    selected: selection.requestId === undefined ? undefined : selected,
    recovering,
    dispatched: (requestId) => {
      setRecovering(requestId);
      setTrail([]);
      activity.reload();
    },
    recoverySubmissions,
    submitRecovery: async (requestId, input) => {
      const previous = recoverySubmissionsRef.current[requestId];
      if (previous?.pending) return;
      const sent = { input: previous?.input ?? input, pending: true };
      rememberRecovery({ ...recoverySubmissionsRef.current, [requestId]: sent });
      try {
        const result = await submitRecovery(requestId, sent.input);
        // A direct reply can confirm a failed recovery; a polled EXPIRED state
        // could still predate an unanswered submission.
        if (
          result.status === 'EXPIRED' &&
          result.canRecover &&
          live() &&
          recoverySubmissionsRef.current[requestId] === sent
        ) {
          const remaining = { ...recoverySubmissionsRef.current };
          delete remaining[requestId];
          rememberRecovery(remaining);
        }
        return result;
      } catch (cause) {
        // A retry refusal cannot prove that the earlier send has stopped.
        if (
          previous === undefined &&
          live() &&
          recoverySubmissionsRef.current[requestId] === sent &&
          refusedBeforeDispatch(cause)
        ) {
          const remaining = { ...recoverySubmissionsRef.current };
          delete remaining[requestId];
          rememberRecovery(remaining);
        }
        throw cause;
      } finally {
        if (live() && recoverySubmissionsRef.current[requestId] === sent) {
          rememberRecovery({ ...recoverySubmissionsRef.current, [requestId]: { ...sent, pending: false } });
        }
        if (live()) {
          activity.reload();
          selected.reload();
        }
      }
    },
    olderCursor: activity.data?.nextCursor ?? undefined,
    canShowNewer: trail.length > 0,
    showOlder: (next) => setTrail((seen) => [...seen, next]),
    showNewer: () => setTrail((seen) => seen.slice(0, -1)),
  };
}
