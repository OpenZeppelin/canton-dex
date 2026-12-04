import type { DexClient, PoolSummary } from '@canton-dex/client';
import { Button, Card } from '@openzeppelin/ui-components';
import { useEffect, useRef, useState } from 'react';
import { ErrorBanner, useAsync } from '../../app/async';
import { TraderPoolPage } from './TraderPoolPage';
import type { RecordDepositRequest } from './useRecordDepositRequest';
import './pools.css';

function poolAccessLabel(hasPoolAccess: boolean, catalogueError?: Error) {
  if (catalogueError) return 'Access unavailable';
  return hasPoolAccess ? 'Access approved' : 'Access required';
}

function poolSpotPrice({ spotPrice, quoteSymbol, baseSymbol }: PoolSummary, catalogueError?: Error) {
  return spotPrice === null || catalogueError ? null : `${spotPrice} ${quoteSymbol} per ${baseSymbol}`;
}

export function TraderPools({
  client,
  recordDepositRequest,
}: {
  client: DexClient;
  recordDepositRequest: RecordDepositRequest;
}) {
  const pools = useAsync((signal) => client.pools.list({ signal }), { pollWhile: () => true });
  const [openPoolId, setOpenPoolId] = useState<string>();
  const catalogueHeading = useRef<HTMLHeadingElement>(null);
  const openPool = pools.data?.find(({ poolId }) => poolId === openPoolId);

  useEffect(() => {
    if (!openPoolId) catalogueHeading.current?.focus();
  }, [openPoolId]);

  const catalogueError = <ErrorBanner error={pools.error} title="Could not load pools" onRetry={pools.reload} />;
  if (openPool) {
    return (
      <>
        {catalogueError}
        <TraderPoolPage
          key={openPool.poolId}
          pool={openPool}
          spotPrice={pools.error ? null : openPool.spotPrice}
          canDeposit={openPool.hasPoolAccess && !pools.error}
          accessLabel={poolAccessLabel(openPool.hasPoolAccess, pools.error)}
          recordDepositRequest={recordDepositRequest}
          onBack={() => {
            setOpenPoolId(undefined);
          }}
        />
      </>
    );
  }

  return (
    <section className="flex flex-col gap-6">
      <h1 ref={catalogueHeading} tabIndex={-1}>
        Pools
      </h1>
      {catalogueError}
      {!pools.data && !pools.error && <p role="status">Loading pools…</p>}
      {pools.data?.length === 0 && <p>No pools available.</p>}
      {pools.data && pools.data.length > 0 && (
        <div className="pool-catalogue-grid">
          {pools.data.map((pool) => (
            <Card className="pool-catalogue-card" key={pool.poolId}>
              <h2>{pool.name}</h2>
              <p className="text-sm text-muted-foreground">{poolAccessLabel(pool.hasPoolAccess, pools.error)}</p>
              <p className="break-words text-sm text-muted-foreground">
                {poolSpotPrice(pool, pools.error) ?? 'Spot price unavailable'}
              </p>
              <div className="pool-card-actions">
                <Button
                  type="button"
                  variant="ghost"
                  className="pool-open-button"
                  onClick={() => {
                    setOpenPoolId(pool.poolId);
                  }}
                  aria-label={`View pool ${pool.name}`}
                >
                  View pool <span aria-hidden="true">→</span>
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}
    </section>
  );
}
