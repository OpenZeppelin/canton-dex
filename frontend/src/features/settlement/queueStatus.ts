import type { Settlement, SettlementMonitoring, SettlementPolicy } from '../../lib/api/types';
import { poolHealthLabels } from '../../lib/labels';
import { compareInstants } from '../../lib/instant';
import type { Family, FamilySummary } from './queueRows';
import { invariantMatchesReserves, observationAgeSeconds } from './reserves';
import { monitoringStaleSeconds } from './polling';
import { IN_FLIGHT_STATUSES } from './useBatchHistory';

export interface QueueStatus {
  kind:
    | 'waiting-active-batch'
    | 'awaiting-batch-confirmation'
    | 'preparing-batch'
    | 'executing-batch'
    | 'sending-run'
    | 'awaiting-run-result'
    | 'waiting-run-result'
    | 'reading-pool'
    | 'paused'
    | 'needs-attention'
    | 'waiting-initial-liquidity'
    | 'stale-observation'
    | 'reading-queue'
    | 'awaiting-request-confirmation'
    | 'waiting-full-batch'
    | 'ready-automatic'
    | 'waiting-requests'
    | 'ready-manual'
    | 'idle';
  label: string;
  detail?: string;
  tone: 'neutral' | 'automatic' | 'progress' | 'warning' | 'danger';
  activeBatch?: Settlement;
}

/** The most recent finished attempt stays separate from whatever the queue is doing now. */
export function latestCompletedBatch(
  batches: readonly Settlement[] | undefined,
  family: Family,
): Settlement | undefined {
  return batches
    ?.filter(
      (batch) => !IN_FLIGHT_STATUSES.has(batch.status) && batch.requests.some((request) => request.type === family),
    )
    .reduce<Settlement | undefined>(
      (latest, batch) => (!latest || compareInstants(batch.createdAt, latest.createdAt) > 0 ? batch : latest),
      undefined,
    );
}

/** Dispatch state follows current venue observations; a historical rejection cannot make the queue fail. */
export function queueStatus({
  family,
  summary,
  policy,
  monitoring,
  paused,
  unansweredRunFamily,
  runPending = false,
  now,
}: {
  family: Family;
  summary: FamilySummary | undefined;
  policy: SettlementPolicy | undefined;
  monitoring: SettlementMonitoring | undefined;
  paused: boolean;
  unansweredRunFamily?: Family;
  runPending?: boolean;
  now: number;
}): QueueStatus {
  const active = monitoring?.activeSettlement;
  if (active && IN_FLIGHT_STATUSES.has(active.status)) {
    if (!active.requests.some((request) => request.type === family)) {
      return {
        kind: 'waiting-active-batch',
        label: 'Waiting for active batch',
        detail: 'One active batch per pool',
        tone: 'neutral',
        activeBatch: active,
      };
    }
    if (active.status === 'UNRESOLVED') {
      return {
        kind: 'awaiting-batch-confirmation',
        label: 'Awaiting confirmation',
        detail: 'Checking the ledger outcome',
        tone: policy?.automaticEnabled ? 'automatic' : 'progress',
        activeBatch: active,
      };
    }
    return {
      kind: active.status === 'PREPARING' ? 'preparing-batch' : 'executing-batch',
      label: active.status === 'PREPARING' ? 'Preparing batch' : 'Executing batch',
      detail: active.status === 'PREPARING' ? 'Checking requests and reserves' : 'Submitting to the ledger',
      tone: 'progress',
      activeBatch: active,
    };
  }

  if (unansweredRunFamily) {
    if (unansweredRunFamily === family) {
      return {
        kind: runPending ? 'sending-run' : 'awaiting-run-result',
        label: runPending ? 'Sending run' : 'Awaiting run result',
        detail: runPending ? 'Waiting for the venue response' : 'Retry the saved run to check its outcome',
        tone: 'progress',
      };
    }
    return {
      kind: 'waiting-run-result',
      label: 'Waiting for run result',
      detail: 'One active run per pool',
      tone: 'progress',
    };
  }
  if (!monitoring)
    return {
      kind: 'reading-pool',
      label: 'Reading pool state',
      tone: 'neutral',
    };

  if (paused) {
    return {
      kind: 'paused',
      label: 'Pool paused',
      detail: policy?.automaticEnabled ? 'Automatic remains enabled' : undefined,
      tone: 'warning',
    };
  }
  if (monitoring.pool.health !== 'READY' && monitoring.pool.health !== 'EMPTY') {
    return {
      kind: 'needs-attention',
      label: 'Needs attention',
      detail: monitoring.pool.reason ?? poolHealthLabels[monitoring.pool.health],
      tone: 'danger',
    };
  }
  if (invariantMatchesReserves(monitoring.pool.reserves) === false) {
    return {
      kind: 'needs-attention',
      label: 'Needs attention',
      detail: 'Reserve invariant mismatch',
      tone: 'danger',
    };
  }
  if (monitoring.pool.health === 'EMPTY' && family !== 'deposit') {
    return {
      kind: 'waiting-initial-liquidity',
      label: 'Waiting for initial liquidity',
      tone: 'warning',
    };
  }
  const age = observationAgeSeconds(monitoring.pool.observedAt, now);
  if (age === null || age > monitoringStaleSeconds(monitoring)) {
    return {
      kind: 'stale-observation',
      label: 'Observation out of date',
      detail: 'Refresh the pool state',
      tone: 'warning',
    };
  }
  if (monitoring.blockedReason && (!monitoring.blockedRequest || monitoring.blockedRequest.type === family)) {
    return {
      kind: 'needs-attention',
      label: 'Needs attention',
      detail: monitoring.blockedReason,
      tone: 'danger',
    };
  }
  if (!summary || !policy) return { kind: 'reading-queue', label: 'Reading queue', tone: 'neutral' };
  if (policy.batchSize > policy.maxBatchSize) {
    return {
      kind: 'needs-attention',
      label: 'Needs attention',
      detail: `Update batch size (maximum ${policy.maxBatchSize})`,
      tone: 'danger',
    };
  }
  if (summary.inFlight > 0) {
    return {
      kind: 'awaiting-request-confirmation',
      label: 'Awaiting request confirmation',
      detail: `${summary.inFlight} in flight`,
      tone: 'progress',
    };
  }
  if (summary.attention > 0) {
    return {
      kind: 'needs-attention',
      label: 'Needs attention',
      detail: `${summary.attention} ${summary.attention === 1 ? 'request needs' : 'requests need'} review`,
      tone: 'danger',
    };
  }
  if (policy.automaticEnabled) {
    if (family === 'swap' && summary.ready < policy.batchSize) {
      return {
        kind: 'waiting-full-batch',
        label: 'Waiting for full batch',
        detail: `${policy.batchSize - summary.ready} more needed`,
        tone: 'automatic',
      };
    }
    return {
      kind: summary.ready > 0 ? 'ready-automatic' : 'waiting-requests',
      label: summary.ready > 0 ? 'Ready for automatic batch' : 'Waiting for requests',
      tone: 'automatic',
    };
  }
  return {
    kind: summary.ready > 0 ? 'ready-manual' : 'idle',
    label: summary.ready > 0 ? 'Ready to run' : 'No requests waiting',
    tone: summary.ready > 0 ? 'progress' : 'neutral',
  };
}
