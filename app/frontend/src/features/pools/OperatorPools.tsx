import type { DexClient, PoolSummary } from '@canton-dex/client';
import { Button, Card } from '@openzeppelin/ui-components';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import {
  formatPoolSpotPrice,
  operatorPoolPausedLabel,
  poolLoadErrorMessage,
  poolRunningLabel,
  poolsLoadingMessage,
} from './helpers';
import './pools.css';

/** The operator's delegated pools, each with its pause: the backend records a paused pool's requests but settles none. */
export function OperatorPools({ client }: { client: DexClient }) {
  const pools = useAsync((signal) => client.pools.listPools({ signal }));
  const changePause = useAction(async ({ poolId, paused }: PoolSummary) => {
    try {
      await (paused ? client.admin.resumePool(poolId) : client.admin.pausePool(poolId));
    } finally {
      // A pause that answers 503 is saved all the same.
      pools.reload();
    }
  });

  return (
    <section className="flex flex-col gap-6">
      <h1>Pools</h1>
      <ErrorBanner error={pools.error} title={poolLoadErrorMessage} onRetry={pools.reload} />
      <ErrorBanner error={changePause.error} title="Could not change the pause" />
      {!pools.data && !pools.error && <p role="status">{poolsLoadingMessage}</p>}
      {!pools.error && pools.data?.length === 0 && <p>No delegated pools.</p>}
      {pools.data && pools.data.length > 0 && (
        <div className="pool-catalogue-grid">
          {pools.data.map((pool) => {
            const action = pool.paused ? 'Resume' : 'Pause';
            return (
              <Card role="group" aria-label={pool.name} className="pool-catalogue-card" key={pool.poolId}>
                <h2>{pool.name}</h2>
                <p className="break-words text-sm text-muted-foreground">{formatPoolSpotPrice(pool)}</p>
                <p className="text-sm text-muted-foreground">
                  {pool.paused ? operatorPoolPausedLabel : poolRunningLabel}
                </p>
                <div className="pool-card-actions">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={changePause.pending}
                    onClick={() => void changePause.perform(pool)}
                    aria-label={`${action} pool ${pool.name}`}
                  >
                    {action}
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </section>
  );
}
