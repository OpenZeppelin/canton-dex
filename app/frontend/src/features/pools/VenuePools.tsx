import type { DexClient, PoolSummary } from '@canton-dex/client';
import {
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@openzeppelin/ui-components';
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

const createdPoolElementId = 'created-pool';

/**
 * The venue's pools and pool proposals. The operator sees its delegated pools, each with its pause, and proposes new
 * pools; the DVV sees its pools and accepts proposals. The backend records a paused pool's requests but settles none.
 * After a failed read the pause is unknown, so the card shows no status and offers no action until a read succeeds.
 */
export function VenuePools({ client, role }: { client: DexClient; role: 'OPERATOR' | 'DVV' }) {
  const pools = useAsync((signal) => client.pools.listPools({ signal }), { pollWhile: () => true });
  const [createdId, setCreatedId] = useState<string>();
  const [highlighted, setHighlighted] = useState(false);
  const created = !pools.error && pools.data?.find((pool) => pool.poolId === createdId);
  const operator = role === 'OPERATOR';
  const [pauseId, setPauseId] = useState<string>();
  const poolToPause = pools.data?.find((pool) => pool.poolId === pauseId && !pool.paused);
  // A pool paused elsewhere ends the selection, so a later resume does not reopen the confirmation.
  if (pauseId && !pools.error && pools.data && !poolToPause) setPauseId(undefined);
  function cancelPause() {
    setPauseId(undefined);
  }

  function onCreated(poolId: string) {
    setCreatedId(poolId);
    setHighlighted(false);
    pools.reload();
  }

  /** Brings the new pool's card into view and focus, and marks it until the focus moves on. */
  function onViewCreated() {
    const card = document.getElementById(createdPoolElementId);
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.focus({ preventScroll: true });
    setHighlighted(true);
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
              <Card
                role="group"
                aria-label={pool.name}
                className={
                  pool === created && highlighted ? 'pool-catalogue-card pool-card-highlighted' : 'pool-catalogue-card'
                }
                key={pool.poolId}
                {...(pool === created && {
                  id: createdPoolElementId,
                  tabIndex: -1,
                  onBlur: () => {
                    setHighlighted(false);
                  },
                })}
              >
                <h2>{pool.name}</h2>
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
                      onClick={() => {
                        if (pool.paused) void changePause.perform(pool);
                        else setPauseId(pool.poolId);
                      }}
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
      {operator && poolToPause && (
        <Dialog open onOpenChange={cancelPause}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Pause {poolToPause.name}?</DialogTitle>
              <DialogDescription>
                New quotes, settlements and fund returns stop until you resume this pool. Existing requests stay queued.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={cancelPause}>
                Cancel
              </Button>
              <Button
                disabled={changePause.pending || !!pools.error}
                onClick={() => {
                  setPauseId(undefined);
                  void changePause.perform(poolToPause);
                }}
              >
                Confirm pause
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {created && (
        <p role="status">
          Pool created.{' '}
          <Button variant="link" type="button" className="h-auto p-0" onClick={onViewCreated}>
            View {created.name}
          </Button>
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
