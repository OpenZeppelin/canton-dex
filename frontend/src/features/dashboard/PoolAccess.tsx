import { Button } from '@openzeppelin/ui-components';
import { useId } from 'react';
import type { PoolSummary } from '../../lib/api/types';
import { pairSymbols, shortContract } from '../../lib/labels';
import { TokenPair } from '../../ui/TokenLogo';
import { PoolPauseStatus } from '../pools/PoolStatus';

/** The pools the ledger has opened to the trader; a failed access read keeps them readable but not tradable. */
export function PoolAccess({
  pools,
  accessUnavailable,
  onTrade,
}: {
  pools: readonly PoolSummary[];
  accessUnavailable: boolean;
  onTrade: (poolId: string) => void;
}) {
  const statusId = useId();
  return (
    <ul className="account-pool-list">
      {pools.map((pool, index) => {
        const descriptionId = `${statusId}-${index}`;
        return (
          <li key={pool.poolId} className="account-pool">
            <div className="flex min-w-0 items-center gap-2.5">
              <TokenPair tokens={pairSymbols(pool.name).map((symbol) => ({ symbol }))} />
              <div className="flex min-w-0 flex-col [&>*]:truncate">
                <span className="text-sm font-semibold">{pool.name}</span>
                <span className="text-muted-foreground text-xs font-mono">{shortContract(pool.poolId)}</span>
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Trade ${pool.name}`}
              aria-describedby={`${descriptionId}-pause${accessUnavailable ? ` ${descriptionId}` : ''}`}
              disabled={accessUnavailable}
              onClick={() => onTrade(pool.poolId)}
            >
              Trade
            </Button>
            <div className="account-pool-status">
              <span id={`${descriptionId}-pause`}>
                <PoolPauseStatus pause={pool} />
              </span>
            </div>
            {accessUnavailable ? (
              <p id={descriptionId} className="account-pool-message text-muted-foreground text-xs">
                Pool access could not be checked.
              </p>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
