import { Badge, Button } from '@openzeppelin/ui-components';
import { ArrowRight, RefreshCw } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import { useDexClient, useSession } from '../../app/runtime';
import { useAsync } from '../../app/useAsync';
import { pollingInterval } from '../../app/polling';
import { useNow } from '../../app/useNow';
import type { PoolDetail } from '../../lib/api/types';
import { poolHealthLabels, poolHealthTones } from '../../lib/labels';
import { outstandingRunIntent } from '../../lib/runKey';
import { MetricNumber } from '../../ui/MetricNumber';
import { TokenPair } from '../../ui/TokenLogo';
import { PoolPauseStatus } from '../pools/PoolStatus';
import { FAMILIES, policyOf, rowOf, summarize, type Family, type FamilySummary } from './queueRows';
import { queueStatus } from './queueStatus';
import { invariantMatchesReserves, observationAgeSeconds } from './reserves';
import { monitoringStaleSeconds, IN_FLIGHT_STATUSES } from './polling';
import type { MonitoringRead } from './usePoolPause';
import './SettlementPools.css';

function SettlementPoolCard({
  pool,
  refreshKey,
  onSelect,
  now,
  focus,
  readMonitoring,
}: {
  pool: PoolDetail;
  refreshKey: number;
  onSelect: (poolId: string) => void;
  now: number;
  focus: boolean;
  readMonitoring: MonitoringRead;
}) {
  const client = useDexClient();
  const accountId = useSession().current?.accountId ?? 'anonymous';
  const descriptionId = useId();
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focus) button.current?.focus();
  }, [focus]);
  const read = useAsync(
    async (signal) => {
      const [monitoring, requests] = await Promise.all([
        readMonitoring(pool.poolId, signal),
        client.admin.settlements.requests(pool.poolId, 'active', { signal }),
      ]);
      const rows = requests.map(rowOf);
      const summaries = {} as Record<Family, FamilySummary>;
      for (const { type } of FAMILIES) summaries[type] = summarize(rows.filter((row) => row.family === type));
      return { monitoring, summaries };
    },
    [client, pool.poolId, readMonitoring],
    {
      pollWhile: () => true,
      intervalMs: (value) =>
        pollingInterval(
          (value?.monitoring.activeSettlement != null &&
            IN_FLIGHT_STATUSES.has(value.monitoring.activeSettlement.status)) ||
            Object.values(value?.summaries ?? {}).some((summary) => summary.inFlight > 0),
        ),
      retryInitialError: true,
    },
  );
  const previousRefresh = useRef(refreshKey);
  useEffect(() => {
    if (previousRefresh.current !== refreshKey) read.reload();
    previousRefresh.current = refreshKey;
  }, [refreshKey, read.reload]);

  const monitoring = read.data?.monitoring;
  const snapshot = monitoring?.pool;
  const savedRun = outstandingRunIntent(accountId, pool.poolId);
  const unansweredRunFamily = savedRun.status === 'available' ? savedRun.intent.selection.type : undefined;
  const savedRunError = savedRun.status === 'invalid' || savedRun.status === 'unreadable' ? savedRun.error : undefined;
  const unhealthy = snapshot !== undefined && snapshot.health !== 'READY' && snapshot.health !== 'EMPTY';
  const invariantMismatch = snapshot !== undefined && invariantMatchesReserves(snapshot.reserves) === false;
  const age = snapshot ? observationAgeSeconds(snapshot.observedAt, now) : null;
  const stale = snapshot !== undefined && (age === null || age > monitoringStaleSeconds(monitoring));
  const dispatchReason = monitoring?.blockedRequest === null ? monitoring.blockedReason : null;
  const notices: { label: string; detail?: string; tone: string }[] = [];
  if (invariantMismatch) notices.push({ label: 'Reserve invariant mismatch', tone: 'danger' });
  if (unhealthy && snapshot) {
    notices.push({
      label: poolHealthLabels[snapshot.health],
      detail: snapshot.reason ?? undefined,
      tone: poolHealthTones[snapshot.health],
    });
  } else if (snapshot?.health === 'EMPTY') {
    notices.push({ label: 'Waiting for initial liquidity', tone: 'warning' });
  }
  if (stale) notices.push({ label: 'Observation out of date', tone: 'warning' });
  if (dispatchReason) notices.push({ label: 'Dispatch needs attention', detail: dispatchReason, tone: 'danger' });
  if (savedRunError)
    notices.push({ label: 'Saved run needs attention', detail: savedRunError.message, tone: 'warning' });
  const instruments = [pool.settings.baseInstrumentId, pool.settings.quoteInstrumentId];

  return (
    <article className="settlement-pool-card" aria-label={pool.name}>
      <button
        ref={button}
        type="button"
        className="settlement-pool-card-link"
        aria-label={`View settlement, ${pool.name}`}
        aria-describedby={`${descriptionId}-state ${descriptionId}-reserves ${descriptionId}-queues${notices.length > 0 ? ` ${descriptionId}-notices` : ''}`}
        onClick={() => onSelect(pool.poolId)}
      >
        <span className="settlement-pool-card-heading">
          <TokenPair tokens={instruments.map(({ admin, id }) => ({ symbol: id, seed: `${admin}:${id}` }))} />
          <span className="settlement-pool-card-name">{pool.name}</span>
          <span id={`${descriptionId}-state`} title="Trading status">
            <span className="sr-only">Trading </span>
            <PoolPauseStatus pause={pool} compact />
          </span>
        </span>

        {notices.length > 0 ? (
          <span id={`${descriptionId}-notices`} className="settlement-pool-card-notices">
            {notices.map(({ label, detail, tone }) => (
              <span className="settlement-pool-card-notice" data-tone={tone} key={label} title={detail}>
                <span>{label}</span>
                {detail ? <span className="settlement-pool-card-notice-detail">{detail}</span> : null}
              </span>
            ))}
          </span>
        ) : null}

        <span className="settlement-pool-card-reserves" id={`${descriptionId}-reserves`}>
          {instruments.map((instrument, index) => {
            const value = index === 0 ? snapshot?.reserves.baseReserve : snapshot?.reserves.quoteReserve;
            return (
              <span className="settlement-pool-card-reserve" key={`${instrument.admin}:${instrument.id}`}>
                <span className="settlement-pool-card-reserve-label">{instrument.id} reserve</span>
                <span className="settlement-pool-card-reserve-value">
                  {value === undefined ? '—' : <MetricNumber value={value} />}
                </span>
              </span>
            );
          })}
        </span>

        <span className="settlement-pool-card-queues" id={`${descriptionId}-queues`}>
          {FAMILIES.map(({ type, noun }) => {
            const policy = policyOf(monitoring?.policies, type);
            const summary = read.data?.summaries[type];
            const current = queueStatus({
              family: type,
              summary,
              policy,
              monitoring,
              paused: pool.paused,
              unansweredRunFamily,
              now,
            });
            const sharedState =
              (current.kind === 'needs-attention' && (unhealthy || invariantMismatch || dispatchReason)) ||
              (current.kind === 'waiting-initial-liquidity' && snapshot?.health === 'EMPTY') ||
              (current.kind === 'stale-observation' && stale);
            const showCurrent = !sharedState && (!savedRunError || current.activeBatch !== undefined);
            const unavailable =
              read.error !== undefined && read.data === undefined && unansweredRunFamily === undefined;
            return (
              <span className="settlement-pool-card-queue" key={type}>
                <span className="settlement-pool-card-queue-info">
                  <span className="settlement-pool-card-queue-heading">
                    <span className="settlement-pool-card-queue-name">{noun}</span>
                    {policy ? (
                      <Badge
                        tone={policy.automaticEnabled ? 'warning' : 'neutral'}
                        label={policy.automaticEnabled ? 'Automatic' : 'Manual'}
                        className="settlement-pool-card-mode"
                        data-automatic={policy.automaticEnabled}
                      />
                    ) : (
                      <span className="settlement-pool-card-mode-unknown">
                        <span aria-hidden="true">—</span>
                        <span className="sr-only">Unknown queue mode</span>
                      </span>
                    )}
                  </span>
                  {showCurrent ? (
                    <span
                      className="settlement-pool-card-current"
                      data-tone={unavailable ? 'warning' : current.tone}
                      title={current.detail}
                    >
                      {unavailable ? 'State unavailable' : current.label}
                    </span>
                  ) : null}
                </span>
                <span className="settlement-pool-card-count">
                  <span className="settlement-pool-card-count-value">{summary?.outstanding ?? '—'}</span>
                  <span>{summary?.outstanding === 1 ? 'request' : 'requests'}</span>
                </span>
              </span>
            );
          })}
        </span>

        <span className="settlement-pool-card-footer">
          <span>View settlement</span>
          <ArrowRight size={16} aria-hidden="true" />
        </span>
      </button>
      {read.error ? (
        <div className="settlement-pool-card-error" role="status">
          <div className="settlement-pool-card-error-heading">
            <span>{read.data ? 'Refresh failed · Last known data' : 'Pool state unavailable'}</span>
            <Button variant="ghost" size="sm" onClick={read.reload} aria-label={`Retry, ${pool.name}`}>
              <RefreshCw size={12} aria-hidden="true" /> Retry
            </Button>
          </div>
          <p>{read.error.message}</p>
        </div>
      ) : null}
    </article>
  );
}

/** The venue's pools, each with its own live queues and saved dispatch modes. */
export function SettlementPools({
  pools,
  refreshKey,
  onSelect,
  focusPoolId,
  readMonitoring,
}: {
  pools: readonly PoolDetail[];
  refreshKey: number;
  onSelect: (poolId: string) => void;
  focusPoolId?: string;
  readMonitoring: MonitoringRead;
}) {
  const now = useNow(true);
  return (
    <div className="settlement-pools-grid">
      {pools.map((pool) => (
        <SettlementPoolCard
          key={pool.poolId}
          pool={pool}
          refreshKey={refreshKey}
          onSelect={onSelect}
          now={now}
          focus={pool.poolId === focusPoolId}
          readMonitoring={readMonitoring}
        />
      ))}
    </div>
  );
}
