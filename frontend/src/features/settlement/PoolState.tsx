import { Banner, CardContent, LoadingButton as Button } from '@openzeppelin/ui-components';
import { cn } from '@openzeppelin/ui-utils';
import type { ReactNode } from 'react';
import type { PoolDetail, SettlementMonitoring } from '../../lib/api/types';
import { formatExact } from '../../lib/decimal';
import { formatAge, formatFeeBps, poolHealthLabels, poolHealthTones } from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { Card } from '../../ui/Card';
import { Disclosure } from '../../ui/Disclosure';
import { PoolPauseStatus } from '../pools/PoolStatus';
import { invariantMatchesReserves, observationAgeSeconds, STALE_OBSERVATION_SECONDS } from './reserves';
import type { PoolPauseControl } from './usePoolPause';

const LABEL = 'text-muted-foreground text-xs font-medium';

function Stat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col">
      <dt className={LABEL}>{label}</dt>
      <dd className="settlement-stat-value text-sm font-medium tabular-nums">{value}</dd>
    </div>
  );
}

/**
 * Whether the venue takes new work for this pool, and the switch that stops
 * it. It sits apart from the health, which is the ledger's answer.
 */
function Trading({ pool, pausing }: { pool: PoolDetail; pausing: PoolPauseControl }) {
  return (
    <div className="settlement-trading flex flex-col gap-2.5 border-t px-5 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className={LABEL}>Trading</span>
          <PoolPauseStatus pause={pool} />
          <span className="text-muted-foreground text-xs">
            {pool.paused
              ? 'New quotes, requests and batches are on hold.'
              : 'Open to new quotes, requests and batches.'}
          </span>
        </div>
        <Button
          size="sm"
          variant={pool.paused ? 'default' : 'outline'}
          loading={pausing.pending}
          disabled={pausing.pending}
          onClick={() => pausing.set(!pool.paused)}
        >
          {pool.paused ? 'Resume pool' : 'Pause pool'}
        </Button>
      </div>
      {pausing.error ? (
        <Banner variant="error" size="compact" dismissible={false}>
          {pausing.error.message}
        </Banner>
      ) : null}
    </div>
  );
}

/**
 * Reserves and health from the venue's latest observation, with its age.
 * The operator's pause is a separate venue record below the observation.
 */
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

  // The venue takes an observation to answer at all, so there is none only
  // while this screen is still waiting for its first answer. The pause needs
  // none: it is the venue's own record.
  if (!snapshot) {
    return (
      <Card>
        <div className="flex items-center gap-3 px-5 py-4">
          <h2 className="text-[0.9375rem] font-semibold">Pool state</h2>
          <span className="text-muted-foreground text-xs">No observation yet</span>
        </div>
        <Trading pool={pool} pausing={pausing} />
      </Card>
    );
  }

  const age = observationAgeSeconds(snapshot.observedAt, now);
  const stale = age === null || age > STALE_OBSERVATION_SECONDS;
  const invariantHolds = invariantMatchesReserves(snapshot.reserves);
  const ratio = (value: string) => `${formatExact(value)} ${quoteLabel} per ${baseLabel}`;
  // An empty pool has no ratio to divide, so the venue sends no price, and the
  // configured ratio is what prices its first deposit.
  const empty = snapshot.reserves.spotPrice === null;
  // A reason with no request behind it is a pool setting that stops dispatch.
  const dispatchReason = monitoring?.blockedRequest === null ? monitoring.blockedReason : null;

  return (
    <Card>
      <div className="settlement-pool-observation flex flex-col gap-5 px-5 py-4">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-[0.9375rem] font-semibold">Pool state</h2>
          <StatusBadge
            tone={poolHealthTones[snapshot.health]}
            dot={snapshot.health !== 'READY'}
            label={poolHealthLabels[snapshot.health]}
          />
          <span
            className={cn(
              'ml-auto text-xs tabular-nums',
              stale ? 'font-semibold text-[color:var(--warning)]' : 'text-muted-foreground',
            )}
          >
            {age === null
              ? 'Timestamp unavailable'
              : stale
                ? `Stale data · ${formatAge(snapshot.observedAt, now)}`
                : `Observed ${formatAge(snapshot.observedAt, now)} ago`}
          </span>
        </div>
        <div className="settlement-pool-metrics">
          <dl className="settlement-reserves">
            <Stat label={`${baseLabel} reserve`} value={formatExact(snapshot.reserves.baseReserve)} />
            <Stat label={`${quoteLabel} reserve`} value={formatExact(snapshot.reserves.quoteReserve)} />
          </dl>
          <dl className="settlement-pool-facts">
            <Stat label="LP supply" value={formatExact(snapshot.lpTokenSupply)} />
            <Stat
              label="Spot price"
              value={empty ? 'None until the first deposit' : ratio(snapshot.reserves.spotPrice!)}
            />
            {empty ? <Stat label="Initial ratio" value={ratio(snapshot.initialRatio)} /> : null}
            <Stat label="Fee" value={formatFeeBps(snapshot.feeBps)} />
          </dl>
        </div>
        <Disclosure summary="Observation details">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
            <dt className="text-muted-foreground">Ledger offset</dt>
            <dd className="font-mono tabular-nums">{snapshot.ledgerOffset}</dd>
            <dt className="text-muted-foreground">State ID</dt>
            <dd className="break-all font-mono">{snapshot.reserves.stateId ?? 'Not observed'}</dd>
          </dl>
        </Disclosure>
      </div>

      {snapshot.reason || invariantHolds === false || dispatchReason ? (
        <CardContent className="flex flex-col gap-2 px-5 pt-0 pb-4">
          {snapshot.reason ? (
            <Banner variant="warning" size="compact" dismissible={false}>
              {snapshot.reason}
            </Banner>
          ) : null}
          {invariantHolds === false ? (
            <Banner variant="warning" size="compact" dismissible={false}>
              The reported invariant does not match the reserves.
            </Banner>
          ) : null}
          {dispatchReason ? (
            <Banner variant="warning" title="This pool cannot dispatch a batch" size="compact" dismissible={false}>
              {dispatchReason}
            </Banner>
          ) : null}
        </CardContent>
      ) : null}

      <Trading pool={pool} pausing={pausing} />
    </Card>
  );
}
