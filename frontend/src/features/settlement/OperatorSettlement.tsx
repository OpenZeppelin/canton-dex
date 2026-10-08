import { useState } from 'react';
import { Card } from '../../ui/Card';
import { SelectControl } from '../../ui/Field';
import { EmptyState, ErrorState, Loading, RefreshFailure } from '../../ui/States';
import { PageHeader } from '../../ui/PageHeader';
import { PoolSettlement } from './PoolSettlement';
import { usePoolPause } from './usePoolPause';
import './settlement.css';

/**
 * One pool's settlement, and nothing else.
 *
 * The chosen pool is the scope of every read and every command below it: its
 * settings, its queue, its state and its batches. Nothing is shared between
 * pools, and nothing is remembered outside the venue's own database.
 */
export function OperatorSettlement() {
  const [chosen, setChosen] = useState('');

  const { pools, pausing } = usePoolPause();
  const available = pools.data ?? [];
  // A catalogue that no longer holds the chosen pool must not leave the
  // selection, or the reads under it, pointing at nothing.
  const pool = available.find((candidate) => candidate.poolId === chosen) ?? available[0];

  if (pools.loading && pools.data === undefined) return <Loading label="Loading pools" />;
  if (pools.error && pools.data === undefined) {
    return <ErrorState error={pools.error} onRetry={pools.reload} />;
  }

  return (
    <div className="settlement-workspace flex flex-col gap-6 fade-in">
      <PageHeader
        title="Settlement"
        actions={
          pool ? (
            <div className="settlement-pool-picker w-64 max-w-full">
              <SelectControl
                label="Pool"
                hideLabel
                value={pool.poolId}
                onValueChange={setChosen}
                options={available.map((candidate) => ({
                  value: candidate.poolId,
                  label: candidate.paused ? `${candidate.name} · Paused` : candidate.name,
                }))}
              />
            </div>
          ) : null
        }
      />

      {pools.error ? <RefreshFailure error={pools.error} onRetry={pools.reload} /> : null}

      {pool ? (
        // Keyed on the pool, so one pool's settings and queue can never be on
        // screen under another pool's name.
        <PoolSettlement key={pool.poolId} pool={pool} pausing={pausing(pool.poolId)} />
      ) : (
        <Card>
          <EmptyState title="No pools yet" />
        </Card>
      )}
    </div>
  );
}
