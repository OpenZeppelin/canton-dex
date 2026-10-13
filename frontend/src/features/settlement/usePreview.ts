import { useEffect, useRef } from 'react';
import { useDexClient } from '../../app/runtime';
import { useAsync, type AsyncResult } from '../../app/useAsync';
import { ACTIVE_PREVIEW_POLL_MS } from '../../app/polling';
import type { SettlementPreview, SettlementRequestRef } from '../../lib/api/types';
import type { Family } from './queueRows';
import { STALE_OBSERVATION_SECONDS } from './reserves';

export interface PreviewRead extends AsyncResult<SettlementPreview> {
  /**
   * The pool, its pause, this queue or its policy has moved on since the
   * preview was read, or it has aged.
   */
  stale: boolean;
}

interface Received {
  preview: SettlementPreview;
  /** The queue as this screen last read it when the preview was asked for. */
  queue: string | undefined;
  /** Timed on this machine, so a clock that differs from the venue's cannot age it. */
  receivedAt: number;
}

/**
 * The next batch of one queue, or one request alone, kept in step with what
 * it was projected from.
 *
 * It is read again when the pool, its pause, the queue or its policy changes,
 * and periodically while visible work can run. Every read checks each
 * request against the ledger. Until a new read lands, the old one counts as
 * stale, even when that read fails. Another queue's policy is not part of it.
 */
export function usePreview({
  poolId,
  family,
  retryOf,
  request,
  enabled = true,
  active = true,
  poolVersion,
  policyVersion,
  queue,
  paused,
  now,
}: {
  poolId: string;
  /** The queue previewed, which is the request's own when there is one. */
  family: Family;
  retryOf: string | null;
  /** One request to preview alone, in place of its queue's next batch. */
  request?: SettlementRequestRef;
  /** False while there is nothing to preview. The last read is then dropped. */
  enabled?: boolean;
  /** Periodic projection is needed only while visible work can run. */
  active?: boolean;
  /** The pool version monitoring last observed, which a current preview matches. */
  poolVersion: string | undefined;
  /** The previewed queue's newest confirmed policy version. */
  policyVersion: number | undefined;
  /** What was previewed, as a token that changes whenever a request in it does. */
  queue: string | undefined;
  /** Whether an operator has paused the pool, which a current preview observed too. */
  paused: boolean;
  now: number;
}): PreviewRead {
  const client = useDexClient();
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const basis = JSON.stringify([
    poolId,
    family,
    retryOf,
    request?.type,
    request?.requestId,
    poolVersion,
    policyVersion,
    queue,
    paused,
  ]);
  const basisRef = useRef(basis);
  basisRef.current = basis;
  const requestedBasis = useRef<string | undefined>(undefined);
  // Background reads do not show a spinner, but still own the projection.
  const reading = useRef<AbortSignal | undefined>(undefined);

  const read = useAsync(
    async (signal): Promise<Received> => {
      reading.current = signal;
      requestedBasis.current = basisRef.current;
      const basis = queueRef.current;
      try {
        const preview = request
          ? await client.admin.settlements.previewRequest(poolId, request, {
              signal,
            })
          : await client.admin.settlements.preview(poolId, family, retryOf ?? undefined, { signal });
        return { preview, queue: basis, receivedAt: Date.now() };
      } finally {
        if (reading.current === signal) reading.current = undefined;
      }
    },
    [client, poolId, family, retryOf, request?.type, request?.requestId],
    { enabled, pollWhile: () => active, intervalMs: ACTIVE_PREVIEW_POLL_MS },
  );
  const { data, reload } = read;
  const wasActive = useRef(active);
  useEffect(() => {
    // Resuming runnable work also restarts observation when its basis has not
    // changed: the inactive read deliberately left no polling timer behind.
    if (enabled && active && !wasActive.current && !reading.current) reload();
    wasActive.current = active;
  }, [active, enabled, reload]);

  const selection = data?.preview.selection;
  const moved =
    selection !== undefined &&
    ((poolVersion !== undefined && selection.stateVersion !== poolVersion) ||
      (policyVersion !== undefined && selection.policyVersion !== policyVersion) ||
      data?.preview.pool.paused !== paused ||
      (queue !== undefined && data?.queue !== queue));
  const refreshedBasis = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!enabled || (data !== undefined && !moved && read.error === undefined)) {
      refreshedBasis.current = undefined;
      return;
    }
    if (reading.current || read.loading || refreshedBasis.current === basis) return;
    if (!moved && !(read.error !== undefined && requestedBasis.current !== basis)) return;
    // The first observation can already be newer than the preview. Refresh once
    // per basis, so an older venue response cannot create an immediate retry loop.
    refreshedBasis.current = basis;
    reload();
  }, [basis, data, enabled, moved, read.error, read.loading, reload]);

  const aged = data !== undefined && now - data.receivedAt > STALE_OBSERVATION_SECONDS * 1000;

  const stale = selection !== undefined && (aged || moved);

  return {
    data: data?.preview,
    error: read.error,
    loading: read.loading,
    reload,
    stale,
  };
}
