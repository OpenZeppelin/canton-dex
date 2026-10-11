import { useEffect, useRef, useState } from 'react';
import { Button } from '@openzeppelin/ui-components';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import { Card } from '../../ui/Card';
import { SelectControl } from '../../ui/Field';
import { EmptyState, ErrorState, Loading, RefreshFailure } from '../../ui/States';
import { PageHeader } from '../../ui/PageHeader';
import { PoolSettlement } from './PoolSettlement';
import { SettlementPools } from './SettlementPools';
import { usePoolPause } from './usePoolPause';
import './settlement.css';

/** The pool overview leads to a workspace scoped to the selected pool. */
export function OperatorSettlement({
  poolId,
  onSelectPool,
}: {
  poolId?: string;
  onSelectPool: (poolId: string | undefined) => void;
}) {
  const [refreshKey, setRefreshKey] = useState(0);
  const lastPool = useRef(poolId);
  useEffect(() => {
    if (poolId) lastPool.current = poolId;
  }, [poolId]);

  const { pools, pausing, readMonitoring } = usePoolPause();
  const available = pools.data ?? [];
  const pool = available.find((candidate) => candidate.poolId === poolId);
  const returnPool =
    !poolId && available.some((candidate) => candidate.poolId === lastPool.current) ? lastPool.current : undefined;

  if (pools.loading && pools.data === undefined) return <Loading label="Loading pools" />;
  if (pools.error && pools.data === undefined) {
    return <ErrorState error={pools.error} onRetry={pools.reload} />;
  }

  return (
    <div className="settlement-workspace flex flex-col gap-6 fade-in">
      <PageHeader
        title="Settlement"
        focusKey={poolId ?? 'overview'}
        autoFocus={!returnPool}
        actions={
          available.length > 0 ? (
            <>
              {poolId ? (
                <Button variant="ghost" className="settlement-refresh" onClick={() => onSelectPool(undefined)}>
                  <ArrowLeft size={16} aria-hidden="true" /> All pools
                </Button>
              ) : null}
              {pool ? (
                <div className="settlement-pool-picker w-72 max-w-full">
                  <SelectControl
                    label="Pool"
                    hideLabel
                    value={pool.poolId}
                    onValueChange={onSelectPool}
                    options={available.map((candidate) => ({
                      value: candidate.poolId,
                      label: candidate.paused ? `${candidate.name} · Paused` : candidate.name,
                    }))}
                  />
                </div>
              ) : null}
              <Button
                variant="secondary"
                className="settlement-refresh"
                onClick={() => {
                  pools.reload();
                  setRefreshKey((key) => key + 1);
                }}
              >
                <RefreshCw size={16} aria-hidden="true" /> Refresh
              </Button>
            </>
          ) : null
        }
      />

      {pools.error ? <RefreshFailure error={pools.error} onRetry={pools.reload} /> : null}

      {poolId && !pool ? (
        <Card>
          <EmptyState
            title="Pool no longer available"
            action={
              <Button variant="secondary" onClick={() => onSelectPool(undefined)}>
                All pools
              </Button>
            }
          />
        </Card>
      ) : pool ? (
        // Keyed on the pool, so one pool's settings and queue can never be on
        // screen under another pool's name.
        <PoolSettlement
          key={pool.poolId}
          pool={pool}
          pausing={pausing(pool.poolId)}
          refreshKey={refreshKey}
          readMonitoring={readMonitoring}
        />
      ) : available.length > 0 ? (
        <SettlementPools
          pools={available}
          refreshKey={refreshKey}
          onSelect={onSelectPool}
          focusPoolId={returnPool}
          readMonitoring={readMonitoring}
        />
      ) : (
        <Card>
          <EmptyState title="No pools yet" />
        </Card>
      )}
    </div>
  );
}
