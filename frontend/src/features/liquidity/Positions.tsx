import { Button } from '@openzeppelin/ui-components';
import { ArrowUpRight, Plus } from 'lucide-react';
import { useId } from 'react';
import type { AsyncResult } from '../../app/useAsync';
import { useWalletConnection } from '../../app/walletConnection';
import type { LpPosition, LpPositions, PoolSummary, TokenBalance } from '../../lib/api/types';
import { formatExact } from '../../lib/decimal';
import { Card, CardHeader } from '../../ui/Card';
import { AsyncSection, EmptyState } from '../../ui/States';
import { PoolPauseStatus } from '../pools/PoolStatus';
import { instrumentLabel } from '../swap/terms';
import { sharePercent } from './terms';
import { WalletAction } from '../wallet/WalletAction';

/** Positions remain visible when access is revoked or the pool is paused. */
export function Positions({
  positions,
  balances,
  openPoolIds,
  catalogue,
  onManage,
  onCreatePosition,
  onExplorePools,
}: {
  positions: AsyncResult<LpPositions>;
  balances: readonly TokenBalance[];
  openPoolIds: readonly string[];
  catalogue: readonly PoolSummary[];
  onManage: (position: LpPosition, trigger: HTMLButtonElement) => void;
  onCreatePosition?: () => void;
  onExplorePools?: () => void;
}) {
  const title = useId();
  const { ready: walletReady } = useWalletConnection();
  return (
    <Card className="liquidity-positions">
      <CardHeader title="Your positions" titleId={title} />
      <AsyncSection result={positions} label="Loading your positions" rows={2}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState
              title="No positions yet"
              description={
                walletReady ? 'Choose a pool to add liquidity.' : 'Connect your wallet to create a position.'
              }
              action={
                onCreatePosition || onExplorePools ? (
                  <WalletAction aria-label="Connect wallet to create a position">
                    <Button onClick={onCreatePosition ?? onExplorePools}>
                      <Plus size={16} aria-hidden="true" /> Create position
                    </Button>
                  </WalletAction>
                ) : undefined
              }
            />
          ) : (
            <div className="liquidity-position-list" aria-labelledby={title}>
              {page.items.map((position) => {
                const pause = catalogue.find((pool) => pool.poolId === position.poolId);
                const hasAccess = openPoolIds.includes(position.poolId);
                const base = instrumentLabel(balances, position.baseInstrument);
                const quote = instrumentLabel(balances, position.quoteInstrument);
                const pair = `${base} / ${quote}`;
                return (
                  <article key={position.poolId} className="liquidity-position">
                    <div className="liquidity-position-heading">
                      <div className="liquidity-position-identity">
                        <span className="liquidity-pool-symbols" aria-hidden="true">
                          <span>{base.slice(0, 1).toUpperCase()}</span>
                          <span>{quote.slice(0, 1).toUpperCase()}</span>
                        </span>
                        <div>
                          <h3>{position.poolName}</h3>
                          {position.poolName !== pair ? <p>{pair}</p> : null}
                        </div>
                      </div>
                      {pause?.paused ? <PoolPauseStatus pause={pause} /> : null}
                    </div>
                    <div className="liquidity-position-body">
                      <div className="liquidity-composition">
                        <span>Position composition</span>
                        <div className="liquidity-composition-assets">
                          <strong>
                            {formatExact(position.baseValue)} <small>{base}</small>
                          </strong>
                          <strong>
                            {formatExact(position.quoteValue)} <small>{quote}</small>
                          </strong>
                        </div>
                      </div>
                      <dl className="liquidity-position-numbers">
                        <div>
                          <dt>LP available</dt>
                          <dd title={formatExact(position.availableLp)}>{formatExact(position.availableLp)}</dd>
                        </div>
                        <div>
                          <dt>LP in withdrawals</dt>
                          <dd title={formatExact(position.allocatedLp)}>{formatExact(position.allocatedLp)}</dd>
                        </div>
                        <div>
                          <dt>Pool share</dt>
                          <dd>{sharePercent(position.share)}</dd>
                        </div>
                      </dl>
                    </div>
                    <div className="liquidity-position-footer">
                      <span>
                        {!hasAccess ? 'Pool access is required' : pause?.paused ? 'Pool is paused' : 'Access confirmed'}
                      </span>
                      <Button
                        variant="secondary"
                        onClick={(event) => onManage(position, event.currentTarget)}
                        aria-label={`Manage position · ${position.poolName}`}
                      >
                        Manage position <ArrowUpRight size={16} aria-hidden="true" />
                      </Button>
                    </div>
                  </article>
                );
              })}
            </div>
          )
        }
      </AsyncSection>
    </Card>
  );
}
