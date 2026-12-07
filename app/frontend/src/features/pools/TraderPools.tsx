import type { DexClient } from '@canton-dex/client';
import { Button, Card } from '@openzeppelin/ui-components';
import { useEffect, useRef, useState } from 'react';
import { ErrorBanner, useAsync } from '../../app/async';
import { getPoolAccessLabel, formatPoolSpotPrice, poolLoadErrorMessage, poolsLoadingMessage } from './helpers';
import { TraderPoolPage } from './TraderPoolPage';
import type { RecordDepositRequest } from './useRecordDepositRequest';
import type { RecordWithdrawalRequest } from './useRecordWithdrawalRequest';
import './pools.css';

export function TraderPools({
  client,
  recordDepositRequest,
  recordWithdrawalRequest,
}: {
  client: DexClient;
  recordDepositRequest: RecordDepositRequest;
  recordWithdrawalRequest: RecordWithdrawalRequest;
}) {
  const pools = useAsync((signal) => client.pools.listPools({ signal }), { pollWhile: () => true });
  const [openPoolId, setOpenPoolId] = useState<string>();
  // Read only while a pool is open: the catalogue shows no position.
  const positions = useAsync((signal) => client.positions.listPositions({ signal }), {
    enabled: openPoolId !== undefined,
    pollWhile: () => true,
  });
  const catalogueHeading = useRef<HTMLHeadingElement>(null);
  const openPool = pools.data?.find(({ poolId }) => poolId === openPoolId);

  useEffect(() => {
    if (!openPoolId) catalogueHeading.current?.focus();
  }, [openPoolId]);

  const loadErrorBanner = <ErrorBanner error={pools.error} title={poolLoadErrorMessage} onRetry={pools.reload} />;
  if (openPool) {
    return (
      <>
        {loadErrorBanner}
        <TraderPoolPage
          key={openPool.poolId}
          pool={openPool}
          spotPrice={pools.error ? null : openPool.spotPrice}
          canDeposit={openPool.hasPoolAccess && !pools.error}
          accessLabel={getPoolAccessLabel(openPool.hasPoolAccess, pools.error)}
          positions={positions}
          recordDepositRequest={recordDepositRequest}
          recordWithdrawalRequest={recordWithdrawalRequest}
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
      {!pools.data && !pools.error && <p role="status">{poolsLoadingMessage}</p>}
      {!pools.error && pools.data?.length === 0 && <p>No pools available.</p>}
      {pools.data && pools.data.length > 0 && (
        <div className="pool-catalogue-grid">
          {pools.data.map((pool) => (
            <Card role="group" aria-label={pool.name} className="pool-catalogue-card" key={pool.poolId}>
              <h2>{pool.name}</h2>
              <p className="text-sm text-muted-foreground">{getPoolAccessLabel(pool.hasPoolAccess, pools.error)}</p>
              <p className="break-words text-sm text-muted-foreground">{formatPoolSpotPrice(pool, pools.error)}</p>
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
