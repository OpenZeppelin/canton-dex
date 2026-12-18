import type { DexClient, PoolSummary } from '@canton-dex/client';
import { Button, Card } from '@openzeppelin/ui-components';
import { useState } from 'react';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import {
  formatPoolSpotPrice,
  operatorPoolPausedLabel,
  poolLoadErrorMessage,
  poolRunningLabel,
  poolsLoadingMessage,
} from './helpers';
import { PoolProposalReviews, PoolProposals } from './PoolProposals';
import './pools.css';

/**
 * The venue's pools and pool proposals. The operator sees its delegated pools, each with its pause, and proposes new
 * pools; the DVV sees its pools and accepts proposals. The backend records a paused pool's requests but settles none.
 * After a failed read the pause is unknown, so the card shows no status and offers no action until a read succeeds.
 */
export function VenuePools({ client, role }: { client: DexClient; role: 'OPERATOR' | 'DVV' }) {
  const pools = useAsync((signal) => client.pools.listPools({ signal }), { pollWhile: () => true });
  const [createdId, setCreatedId] = useState<string>();
  const created = !pools.error && pools.data?.find((pool) => pool.poolId === createdId);
  const operator = role === 'OPERATOR';
  function onCreated(poolId: string) {
    setCreatedId(poolId);
    pools.reload();
  }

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
      {!pools.error && pools.data?.length === 0 && <p>{operator ? 'No delegated pools.' : 'No pools for this DVV.'}</p>}
      {pools.data && pools.data.length > 0 && (
        <div className="pool-catalogue-grid">
          {pools.data.map((pool) => {
            const action = pool.paused ? 'Resume' : 'Pause';
            return (
              <Card role="group" aria-label={pool.name} className="pool-catalogue-card" key={pool.poolId}>
                <h2 id={pool === created ? 'created-pool' : undefined}>{pool.name}</h2>
                <p className="break-words text-sm text-muted-foreground">{formatPoolSpotPrice(pool, pools.error)}</p>
                <p className="text-sm text-muted-foreground">
                  {pools.error ? 'Status unavailable' : pool.paused ? operatorPoolPausedLabel : poolRunningLabel}
                </p>
                {operator && (
                  <div className="pool-card-actions">
                    <Button
                      type="button"
                      variant="outline"
                      disabled={changePause.pending || pools.error !== undefined}
                      onClick={() => void changePause.perform(pool)}
                      aria-label={`${action} pool ${pool.name}`}
                    >
                      {action}
                    </Button>
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}
      {created && (
        <p role="status">
          Pool created.{' '}
          <a className="underline" href="#created-pool">
            View {created.name}
          </a>
        </p>
      )}
      {operator ? (
        <PoolProposals admin={client.admin} pools={pools.data ?? []} />
      ) : (
        <PoolProposalReviews governance={client.governance} onCreated={onCreated} />
      )}
    </section>
  );
}
