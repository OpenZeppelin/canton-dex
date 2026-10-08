import { Button } from '@openzeppelin/ui-components';
import { ArrowUpRight } from 'lucide-react';
import { useId } from 'react';
import type { AsyncResult } from '../../app/useAsync';
import type { LpPosition, LpPositions, PoolSummary, TokenBalance } from '../../lib/api/types';
import { formatExact } from '../../lib/decimal';
import { Card, CardHeader } from '../../ui/Card';
import { AsyncSection, EmptyState } from '../../ui/States';
import { PoolPauseStatus } from '../pools/PoolStatus';
import { instrumentLabel } from '../swap/terms';
import { sharePercent } from './terms';

/** Positions remain visible when access is revoked or the pool is paused. */
export function Positions({
  positions,
  balances,
  openPoolIds,
  catalogue,
  onManage,
  onExplorePools,
}: {
  positions: AsyncResult<LpPositions>;
  balances: readonly TokenBalance[];
  openPoolIds: readonly string[];
  catalogue: readonly PoolSummary[];
  onManage: (position: LpPosition, trigger: HTMLButtonElement) => void;
  onExplorePools?: () => void;
}) {
  const title = useId();
  return (
    <Card className="liquidity-positions">
      <CardHeader title="Your positions" titleId={title} />
      <AsyncSection result={positions} label="Loading your positions" rows={2}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState
              title="No positions yet"
              description="Choose a pool to add liquidity."
              action={
                onExplorePools ? (
                  <Button variant="secondary" onClick={onExplorePools}>
                    Explore pools
                  </Button>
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
                return (
                  <article key={position.poolId} className="liquidity-position">
                    <div className="liquidity-position-heading">
                      <h3>{position.poolName}</h3>
                      {pause?.paused ? <PoolPauseStatus pause={pause} /> : null}
                    </div>
                    <div className="liquidity-position-body">
                      <div className="liquidity-composition">
                        <span>Position composition</span>
                        <strong>
                          {formatExact(position.baseValue)} <small>{base}</small>
                        </strong>
                        <strong>
                          {formatExact(position.quoteValue)} <small>{quote}</small>
                        </strong>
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
                        {!hasAccess
                          ? 'Pool access is required.'
                          : pause?.paused
                            ? 'Pool is paused.'
                            : 'Manage this pool’s liquidity'}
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
