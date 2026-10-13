import { Banner, Button, LoadingButton, Popover, PopoverContent, PopoverTrigger } from '@openzeppelin/ui-components';
import { cn } from '@openzeppelin/ui-utils';
import { Info } from 'lucide-react';
import type { ReactNode } from 'react';
import type { PoolDetail, SettlementMonitoring } from '../../lib/api/types';
import { formatAge, formatFeeBps, poolHealthLabels, poolHealthTones } from '../../lib/labels';
import { Card } from '../../ui/Card';
import { MetricNumber } from '../../ui/MetricNumber';
import { PoolPauseStatus } from '../pools/PoolStatus';
import { invariantMatchesReserves, observationAgeSeconds } from './reserves';
import { monitoringStaleSeconds } from './polling';
import type { PoolPauseControl } from './usePoolPause';
import './PoolState.css';

function Reserve({ instrument, value }: { instrument: string; value: string | undefined }) {
  return (
    <div className="settlement-ribbon-reserve">
      <dt>{instrument} reserve</dt>
      <dd className="settlement-ribbon-number">{value === undefined ? '—' : <MetricNumber value={value} />}</dd>
      <dd className="settlement-ribbon-unit">{instrument}</dd>
    </div>
  );
}

function PauseButton({ pool, pausing }: { pool: PoolDetail; pausing: PoolPauseControl }) {
  return (
    <LoadingButton
      size="sm"
      variant={pool.paused ? 'default' : 'outline'}
      loading={pausing.pending}
      disabled={pausing.pending}
      onClick={() => pausing.set(!pool.paused)}
    >
      {pool.paused ? 'Resume pool' : 'Pause pool'}
    </LoadingButton>
  );
}

/** Reserves, observation health and the venue's separate trading switch. */
export function PoolState({
  pool,
  monitoring,
  pausing,
  now,
}: {
  pool: PoolDetail;
  monitoring: SettlementMonitoring | undefined;
  pausing: PoolPauseControl;
  now: number;
}) {
  const snapshot = monitoring?.pool;
  const baseLabel = pool.settings.baseInstrumentId.id;
  const quoteLabel = pool.settings.quoteInstrumentId.id;
  const age = snapshot ? observationAgeSeconds(snapshot.observedAt, now) : null;
  const stale = snapshot !== undefined && (age === null || age > monitoringStaleSeconds(monitoring));
  const invariantHolds = snapshot ? invariantMatchesReserves(snapshot.reserves) : null;
  const empty = snapshot?.reserves.spotPrice === null;
  const dispatchReason = monitoring?.blockedRequest === null ? monitoring.blockedReason : null;
  const healthTone = invariantHolds === false ? 'danger' : snapshot ? poolHealthTones[snapshot.health] : 'neutral';
  const healthLabel =
    invariantHolds === false
      ? 'Reserve invariant mismatch'
      : snapshot?.health === 'READY'
        ? 'Pool healthy'
        : snapshot?.health === 'EMPTY'
          ? 'Waiting for initial liquidity'
          : snapshot
            ? poolHealthLabels[snapshot.health]
            : null;
  const observed = !snapshot
    ? 'No observation yet'
    : age === null
      ? 'Timestamp unavailable'
      : stale
        ? `Observation out of date · ${formatAge(snapshot.observedAt, now)}`
        : `Observed ${formatAge(snapshot.observedAt, now)} ago`;

  return (
    <Card className="settlement-pool-ribbon">
      <h2 className="sr-only">Pool state</h2>
      <div className="settlement-ribbon-grid">
        <dl className="settlement-ribbon-column">
          <Reserve instrument={baseLabel} value={snapshot?.reserves.baseReserve} />
        </dl>
        <dl className="settlement-ribbon-column">
          <Reserve instrument={quoteLabel} value={snapshot?.reserves.quoteReserve} />
        </dl>
        <div className="settlement-ribbon-column settlement-ribbon-price">
          <dl>
            <dt>Spot price</dt>
            <dd className="settlement-ribbon-price-number">
              {!snapshot ? (
                '—'
              ) : empty ? (
                'None until the first deposit'
              ) : (
                <MetricNumber value={snapshot.reserves.spotPrice!} />
              )}
            </dd>
            {!empty && snapshot ? (
              <dd className="settlement-ribbon-unit">
                {quoteLabel} per {baseLabel}
              </dd>
            ) : null}
          </dl>
          {empty && snapshot ? (
            <dl className="settlement-ribbon-initial">
              <dt>Initial ratio</dt>
              <dd>
                <MetricNumber value={snapshot.initialRatio} suffix={`${quoteLabel} per ${baseLabel}`} />
              </dd>
            </dl>
          ) : null}
          <dl className="settlement-ribbon-facts">
            <div>
              <dt>Fee</dt>
              <dd>{formatFeeBps(snapshot?.feeBps ?? pool.settings.feeBps)}</dd>
            </div>
            <div>
              <dt>
                LP <span className="sr-only">supply</span>
              </dt>
              <dd>{snapshot ? <MetricNumber value={snapshot.lpTokenSupply} /> : '—'}</dd>
            </div>
          </dl>
        </div>
        <div className="settlement-ribbon-column settlement-ribbon-health">
          <div className="settlement-ribbon-trading">
            <PoolPauseStatus pause={pool} compact />
            <PauseButton pool={pool} pausing={pausing} />
          </div>
          {snapshot ? (
            <p className={cn('settlement-ribbon-health-label', `settlement-ribbon-health-${healthTone}`)}>
              {healthLabel}
            </p>
          ) : null}
          <div className="settlement-ribbon-observed">
            <span className={cn(stale && 'settlement-ribbon-stale')}>{observed}</span>
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="settlement-ribbon-details"
                  aria-label="Observation details"
                >
                  <Info aria-hidden="true" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-80 max-w-[calc(100vw-2rem)]">
                <h3 className="mb-3 text-sm font-semibold">Observation details</h3>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
                  <dt className="text-muted-foreground">Ledger offset</dt>
                  <dd className="font-mono tabular-nums">{snapshot?.ledgerOffset ?? 'Not observed'}</dd>
                  <dt className="text-muted-foreground">State ID</dt>
                  <dd className="break-all font-mono">{snapshot?.reserves.stateId ?? 'Not observed'}</dd>
                  <dt className="text-muted-foreground">Health</dt>
                  <dd>{healthLabel ?? 'Not observed'}</dd>
                  <dt className="text-muted-foreground">Trading</dt>
                  <dd>
                    <PoolPauseStatus pause={pool} />
                  </dd>
                </dl>
                <p className="text-muted-foreground mt-3 text-xs">
                  {pool.paused
                    ? 'New quotes, requests and batches are on hold.'
                    : 'Open to new quotes, requests and batches.'}
                </p>
              </PopoverContent>
            </Popover>
          </div>
        </div>
      </div>
      {snapshot?.reason || invariantHolds === false || dispatchReason || pausing.error ? (
        <div className="settlement-ribbon-warnings">
          {snapshot?.reason ? <PoolWarning>{snapshot.reason}</PoolWarning> : null}
          {invariantHolds === false ? (
            <PoolWarning variant="error">The reported invariant does not match the reserves.</PoolWarning>
          ) : null}
          {dispatchReason ? (
            <PoolWarning title="This pool cannot dispatch a batch">{dispatchReason}</PoolWarning>
          ) : null}
          {pausing.error ? (
            <Banner variant="error" size="compact" dismissible={false}>
              {pausing.error.message}
            </Banner>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}

function PoolWarning({
  title,
  children,
  variant = 'warning',
}: {
  title?: string;
  children: ReactNode;
  variant?: 'warning' | 'error';
}) {
  return (
    <Banner variant={variant} title={title} size="compact" dismissible={false}>
      {children}
    </Banner>
  );
}
