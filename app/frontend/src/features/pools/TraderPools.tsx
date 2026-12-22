import type { DexClient, PoolSummary } from '@canton-dex/client';
import { useEffect, useRef, useState } from 'react';
import { ErrorBanner, useAsync } from '../../app/async';
import { useWalletConnection } from '../../app/walletConnection';
import { getPositionRead, poolLoadErrorMessage, poolsLoadingMessage, positionLoadErrorMessage } from './helpers';
import { operations, TraderPoolPage } from './TraderPoolPage';
import { TraderPoolCard } from './TraderPoolCard';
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

/**
 * The pool cards, with the trader's position in each from one read of the positions. The catalogue is mounted only
 * while it shows, so a return from a pool reads the positions afresh instead of showing an earlier read, and no read
 * runs beside the read of the pool page.
 */
function TraderPoolCatalogue({
  client,
  pools,
  unavailable,
  onOpen,
}: {
  client: DexClient;
  pools: readonly PoolSummary[];
  unavailable: boolean;
  onOpen: (poolId: string) => void;
}) {
  const positions = useAsync((signal) => client.positions.listPositions({ signal }), { pollWhile: () => true });
  const cards = pools.map((pool) => ({ pool, positionRead: getPositionRead(positions, pool, unavailable) }));
  // Before the onboarding ends, the venue refuses the read for every pool without access, and that is not a fault.
  const failed = cards.some(({ positionRead }) => positionRead.outcome === 'failed');
  return (
    <>
      <ErrorBanner
        error={failed ? positions.error : undefined}
        title={positionLoadErrorMessage}
        onRetry={positions.reload}
      />
      <div className="trader-pool-grid">
        {cards.map(({ pool, positionRead }) => (
          <TraderPoolCard
            key={pool.poolId}
            pool={pool}
            unavailable={unavailable}
            positionRead={positionRead}
            onOpen={() => {
              onOpen(pool.poolId);
            }}
          />
        ))}
      </div>
    </>
  );
}

export function TraderPools({ client }: { client: DexClient }) {
  const pools = useAsync((signal) => client.pools.listPools({ signal }), { pollWhile: () => true });
  const { identity } = useWalletConnection();
  const selectionKey = JSON.stringify(['pool-selection', identity]);
  const [selection, setSelection] = useState(() => restorePool(selectionKey));
  const openPoolId = selection?.poolId;
  const catalogueHeading = useRef<HTMLHeadingElement>(null);
  const openPool = pools.data?.find(({ poolId }) => poolId === openPoolId);
  const unavailable = pools.error !== undefined;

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
      <section className="venue-workspace">
        {loadErrorBanner}
        <TraderPoolPage
          key={openPool.poolId}
          client={client}
          pool={openPool}
          unavailable={unavailable}
          operation={selection.operation}
          onOperationChange={(operation) => {
            setSelection({ poolId: openPool.poolId, operation });
          }}
          onReloadPools={pools.reload}
          onBack={() => {
            setSelection(undefined);
          }}
        />
      </section>
    );
  }

  return (
    <section className="venue-workspace">
      <h1 ref={catalogueHeading} tabIndex={-1} className="sr-only">
        Pools
      </h1>
      {loadErrorBanner}
      {!pools.data && !pools.error && <p role="status">{poolsLoadingMessage}</p>}
      {!pools.error && pools.data?.length === 0 && <p>No pools available.</p>}
      {pools.data && pools.data.length > 0 && (
        <TraderPoolCatalogue
          client={client}
          pools={pools.data}
          unavailable={unavailable}
          onOpen={(poolId) => {
            setSelection({ poolId, operation: 'Swap' });
          }}
        />
      )}
    </section>
  );
}
