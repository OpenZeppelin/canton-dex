import { BACKGROUND_POLL_MS, pollingInterval } from '../../app/polling';
import type { Settlement, SettlementMonitoring, SettlementRequest, SettlementStatus } from '../../lib/api/types';
import { hasPendingLiquidityOperation } from '../liquidity/terms';
import { hasPendingSwapOperation } from '../swap/terms';
import { STALE_OBSERVATION_SECONDS } from './reserves';

/** These batches are executing or awaiting a ledger outcome. */
export const IN_FLIGHT_STATUSES: ReadonlySet<SettlementStatus> = new Set(['PREPARING', 'SUBMITTING', 'UNRESOLVED']);

export function monitoringPollInterval(monitoring: SettlementMonitoring | undefined): number {
  return pollingInterval(
    monitoring?.activeSettlement != null && IN_FLIGHT_STATUSES.has(monitoring.activeSettlement.status),
  );
}

export function batchesPollInterval(batches: readonly Settlement[] | undefined): number {
  return pollingInterval(batches?.some((batch) => IN_FLIGHT_STATUSES.has(batch.status)) ?? false);
}

export function requestsPollInterval(requests: readonly SettlementRequest[] | undefined): number {
  return pollingInterval(
    requests?.some((entry) =>
      entry.type === 'swap' ? hasPendingSwapOperation(entry.request) : hasPendingLiquidityOperation(entry.request),
    ) ?? false,
  );
}

/** Display freshness follows the observation cadence; this never authorizes a run. */
export function monitoringStaleSeconds(monitoring: SettlementMonitoring | undefined): number {
  return monitoring?.activeSettlement != null && IN_FLIGHT_STATUSES.has(monitoring.activeSettlement.status)
    ? STALE_OBSERVATION_SECONDS
    : Math.max(STALE_OBSERVATION_SECONDS, (2 * BACKGROUND_POLL_MS) / 1000);
}
