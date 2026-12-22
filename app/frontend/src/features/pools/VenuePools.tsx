import type { DexClient, Onboarding } from '@canton-dex/client';
import { Button, Card } from '@openzeppelin/ui-components';
import { useEffect, useRef, useState } from 'react';
import { ErrorBanner, useAsync, type AsyncRead } from '../../app/async';
import {
  formatPoolSpotPrice,
  operatorPoolPausedLabel,
  poolLoadErrorMessage,
  poolRunningLabel,
  poolsLoadingMessage,
  poolStatusUnavailableLabel,
} from './helpers';
import { OperatorPoolCard } from './OperatorPoolCard';
import { OperatorPoolPage } from './OperatorPoolPage';
import { PoolProposalReviews, PoolProposals } from './PoolProposals';
import { usePermittedRead } from './usePermittedRead';
import './pools.css';

const createdPoolElementId = 'created-pool';

/**
 * The venue's pools and pool proposals. The operator sees its delegated pools and opens one for its details and its
 * pause, and proposes new pools; the DVV sees its pools and accepts proposals. The backend records a paused pool's
 * requests but settles none. After a failed read the pause is unknown, so no status shows and no pause is offered until
 * a read succeeds.
 */
export function VenuePools({
  client,
  role,
  onboardings,
}: {
  client: DexClient;
  role: 'OPERATOR' | 'DVV';
  /** The operator workspace's read of the onboardings, for the access of each pool. */
  onboardings?: AsyncRead<Onboarding[]> | undefined;
}) {
  const read = useAsync((signal) => client.pools.listPools({ signal }), { pollWhile: () => true });
  const operator = role === 'OPERATOR';
  // The operator sees no pool of a read that the venue refused, also after a later failure of another kind.
  const permitted = usePermittedRead(read);
  const pools = operator ? permitted : read;
  const [createdId, setCreatedId] = useState<string>();
  const [highlighted, setHighlighted] = useState(false);
  const created = !pools.error && pools.data?.find((pool) => pool.poolId === createdId);
  const [openPoolId, setOpenPoolId] = useState<string>();
  const catalogueHeading = useRef<HTMLHeadingElement>(null);
  const returnedFromPool = useRef(false);

  useEffect(() => {
    if (openPoolId || !returnedFromPool.current) return;
    returnedFromPool.current = false;
    catalogueHeading.current?.focus();
  }, [openPoolId]);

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

  return (
    <section className={operator ? 'venue-workspace operator-pools' : undefined}>
      {operator && openPoolId && (
        <OperatorPoolPage
          key={openPoolId}
          client={client}
          // A pool that a successful read no longer lists is gone; a failed read keeps the last one shown.
          pool={pools.data?.find(({ poolId }) => poolId === openPoolId)}
          pools={pools}
          onboardings={onboardings}
          onBack={() => {
            returnedFromPool.current = true;
            setOpenPoolId(undefined);
          }}
        />
      )}
      {/* The catalogue stays mounted under an open pool, so a pool proposal in progress keeps its state. */}
      <div className="flex flex-col gap-6" hidden={operator && openPoolId !== undefined}>
        <h1 ref={catalogueHeading} tabIndex={-1} className={operator ? 'sr-only' : undefined}>
          Pools
        </h1>
        <ErrorBanner error={pools.error} title={poolLoadErrorMessage} onRetry={pools.reload} />
        {!pools.data && !pools.error && <p role="status">{poolsLoadingMessage}</p>}
        {!pools.error && pools.data?.length === 0 && (
          <p>{operator ? 'No delegated pools.' : 'No pools for this DVV.'}</p>
        )}
        {operator && pools.data && pools.data.length > 0 && (
          <div className="operator-pool-grid">
            {pools.data.map((pool) => (
              <OperatorPoolCard
                key={pool.poolId}
                pool={pool}
                unavailable={pools.error !== undefined}
                onOpen={() => {
                  setOpenPoolId(pool.poolId);
                }}
              />
            ))}
          </div>
        )}
        {!operator && pools.data && pools.data.length > 0 && (
          <div className="pool-catalogue-grid">
            {pools.data.map((pool) => (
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
                  {pools.error ? poolStatusUnavailableLabel : pool.paused ? operatorPoolPausedLabel : poolRunningLabel}
                </p>
              </Card>
            ))}
          </div>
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
      </div>
    </section>
  );
}
