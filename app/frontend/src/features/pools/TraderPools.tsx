import type { DexClient } from '@canton-dex/client';
import { Button, Card } from '@openzeppelin/ui-components';
import { useEffect, useRef, useState } from 'react';
import { ErrorBanner, useAsync } from '../../app/async';
import { TraderPoolPage } from './TraderPoolPage';
import './pools.css';

function getPoolAccessLabel(hasPoolAccess: boolean, catalogueError?: Error) {
  if (catalogueError) return 'Access unavailable';
  return hasPoolAccess ? 'Access approved' : 'Access required';
}

export function TraderPools({ client }: { client: DexClient }) {
  const pools = useAsync((signal) => client.pools.listPools({ signal }));
  const [openPoolId, setOpenPoolId] = useState<string>();
  const catalogueHeading = useRef<HTMLHeadingElement>(null);
  const openPool = pools.data?.find(({ poolId }) => poolId === openPoolId);

  useEffect(() => {
    if (!openPoolId) catalogueHeading.current?.focus();
  }, [openPoolId]);

  const loadErrorBanner = <ErrorBanner error={pools.error} title="Could not load pools" onRetry={pools.reload} />;
  if (openPool) {
    return (
      <>
        {loadErrorBanner}
        <TraderPoolPage
          pool={openPool}
          accessLabel={getPoolAccessLabel(openPool.hasPoolAccess, pools.error)}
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
      {loadErrorBanner}
      {!pools.data && !pools.error && <p role="status">Loading pools…</p>}
      {pools.data?.length === 0 && <p>No pools available.</p>}
      {pools.data && pools.data.length > 0 && (
        <div className="pool-catalogue-grid">
          {pools.data.map((pool) => (
            <Card className="pool-catalogue-card" key={pool.poolId}>
              <h2>{pool.name}</h2>
              <p className="text-sm text-muted-foreground">{getPoolAccessLabel(pool.hasPoolAccess, pools.error)}</p>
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
