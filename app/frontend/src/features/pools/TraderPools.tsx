import type { DexClient } from '@canton-dex/client';
import { Button, Card } from '@openzeppelin/ui-components';
import { useEffect, useRef, useState } from 'react';
import { ErrorBanner, useAsync } from '../../app/async';
import { useWalletConnection } from '../../app/walletConnection';
import { getPoolStatusLabel, formatPoolSpotPrice, poolLoadErrorMessage, poolsLoadingMessage } from './helpers';
import { operations, TraderPoolPage } from './TraderPoolPage';
import './pools.css';

function restorePool(key: string): { poolId: string; operation: string } | undefined {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (Array.isArray(saved) && typeof saved[0] === 'string') {
      return { poolId: saved[0], operation: operations.find((name) => name === saved[1]) ?? 'Swap' };
    }
  } catch {
    // A missing or unreadable selection opens the catalogue.
  }
}

export function TraderPools({ client }: { client: DexClient }) {
  const pools = useAsync((signal) => client.pools.listPools({ signal }), { pollWhile: () => true });
  const { identity } = useWalletConnection();
  const selectionKey = JSON.stringify(['pool-selection', identity]);
  const [selection, setSelection] = useState(() => restorePool(selectionKey));
  const openPoolId = selection?.poolId;
  const catalogueHeading = useRef<HTMLHeadingElement>(null);
  const openPool = pools.data?.find(({ poolId }) => poolId === openPoolId);

  useEffect(() => {
    if (!openPoolId) catalogueHeading.current?.focus();
  }, [openPoolId]);

  // Save only when the document goes away. Navigating away inside the app leaves the catalogue as the default.
  useEffect(() => {
    function saveSelection() {
      if (!selection) return;
      try {
        sessionStorage.setItem(selectionKey, JSON.stringify([selection.poolId, selection.operation]));
      } catch {
        // Selection persistence is optional.
      }
    }
    try {
      sessionStorage.removeItem(selectionKey);
    } catch {
      return;
    }
    window.addEventListener('pagehide', saveSelection);
    return () => {
      window.removeEventListener('pagehide', saveSelection);
    };
  }, [selectionKey, selection]);

  const loadErrorBanner = <ErrorBanner error={pools.error} title={poolLoadErrorMessage} onRetry={pools.reload} />;
  if (openPool && selection) {
    return (
      <>
        {loadErrorBanner}
        <TraderPoolPage
          key={openPool.poolId}
          client={client}
          pool={openPool}
          spotPrice={pools.error ? null : openPool.spotPrice}
          canRequest={openPool.hasPoolAccess && !openPool.paused && !pools.error}
          statusLabel={getPoolStatusLabel(openPool, pools.error)}
          operation={selection.operation}
          onOperationChange={(operation) => {
            setSelection({ poolId: openPool.poolId, operation });
          }}
          onBack={() => {
            setSelection(undefined);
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
              <p className="text-sm text-muted-foreground">{getPoolStatusLabel(pool, pools.error)}</p>
              <p className="break-words text-sm text-muted-foreground">{formatPoolSpotPrice(pool, pools.error)}</p>
              <div className="pool-card-actions">
                <Button
                  type="button"
                  variant="ghost"
                  className="pool-open-button"
                  onClick={() => {
                    setSelection({ poolId: pool.poolId, operation: 'Swap' });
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
