import type { PoolSummary, Position } from '@canton-dex/client';
import { calculateWithdrawalQuote, isSameAmount, type QuotablePool } from '@canton-dex/shared';
import { Card } from '@openzeppelin/ui-components';
import { useId } from 'react';
import { ErrorBanner } from '../../app/async';
import {
  formatPoolShare,
  formatTokenAmounts,
  getBalance,
  getWithdrawalMaximum,
  positionLoadErrorMessage,
  toQuoteValue,
  unavailableLabel,
  type PoolBalances,
  type PositionRead,
} from './helpers';
import { SummaryFigure } from './SummaryFigure';

/**
 * What one withdrawal of the LP that Max offers pays at the reserves, when that is less than the whole position: some
 * LP is locked, or no single unlocked holding covers the available LP. Undefined for the whole position, and while the
 * LP balance or the reserves are unknown.
 */
function findWithdrawalLimit(
  { lpAvailable, lpLocked }: Position,
  balance: ReturnType<typeof getBalance>,
  pool: QuotablePool | undefined,
) {
  const lpAmount = getWithdrawalMaximum(balance, lpAvailable);
  if (!pool || balance === 'unavailable' || !lpAmount) return;
  if (isSameAmount(lpLocked, '0') && isSameAmount(lpAmount, lpAvailable)) return;
  // The tolerance sets only the least payouts, so the estimate uses none.
  const quote = calculateWithdrawalQuote({ lpAmount, toleranceBps: 0 }, pool);
  return quote.outcome === 'quoted' ? { lpAmount, ...quote.amounts } : undefined;
}

/**
 * The trader's LP tokens in the open pool, what they are worth in its quote token at the spot price, the base and quote
 * they hold in the pool, and the share of the pool they stand for. Shows them only while the last read is current: a
 * failed read hides an earlier position instead of keeping it. An unknown position shows `Unavailable`, never an empty
 * one. The tokens include locked LP, so a note gives the estimate of one withdrawal when it is less.
 */
export function PositionCard({
  pool,
  spotPrice,
  reserves,
  positionRead,
  balances,
  canWithdraw,
  onRetry,
}: {
  pool: PoolSummary;
  /** Null while the spot price is unknown, so the position has no value to show. */
  spotPrice: string | null;
  /** Null while the reserves are unknown, so no withdrawal has an estimate. */
  reserves: PoolSummary['reserves'];
  positionRead: PositionRead;
  balances: PoolBalances;
  canWithdraw: boolean;
  onRetry: () => void;
}) {
  const headingId = useId();
  const position = positionRead.outcome === 'current' ? positionRead.position : undefined;
  const { baseSymbol, quoteSymbol, baseDecimals, quoteDecimals } = pool;
  const limit =
    position && canWithdraw
      ? findWithdrawalLimit(
          position,
          getBalance(balances, pool.lpAdmin, pool.lpSymbol),
          reserves ? { ...reserves, baseDecimals, quoteDecimals } : undefined,
        )
      : undefined;
  return (
    <Card role="group" aria-labelledby={headingId} className="trader-pool-panel">
      <h2 id={headingId}>Your position</h2>
      {positionRead.outcome === 'failed' && (
        <ErrorBanner error={positionRead.error} title={positionLoadErrorMessage} onRetry={onRetry} size="compact" />
      )}
      {positionRead.outcome === 'loading' && <p role="status">Loading your position…</p>}
      {positionRead.outcome === 'unavailable' && <p className="pool-muted">{unavailableLabel}</p>}
      {positionRead.outcome === 'current' && !position && <p className="pool-muted">No LP tokens in this pool.</p>}
      {position && (
        <>
          <p className="trader-position-value">
            {spotPrice === null ? (
              <span className="pool-muted">Value unavailable</span>
            ) : (
              <SummaryFigure amount={toQuoteValue(position.redemption, spotPrice)} unit={quoteSymbol} approximate />
            )}
          </p>
          <dl className="trader-pool-rows trader-pool-rows-ruled">
            <div>
              <dt>{baseSymbol} in pool</dt>
              <dd>{`${position.redemption.baseAmount} ${baseSymbol}`}</dd>
            </div>
            <div>
              <dt>{quoteSymbol} in pool</dt>
              <dd>{`${position.redemption.quoteAmount} ${quoteSymbol}`}</dd>
            </div>
            <div>
              <dt>LP tokens</dt>
              <dd>
                {isSameAmount(position.lpLocked, '0')
                  ? position.lpAvailable
                  : `${position.lpAvailable} + ${position.lpLocked} locked`}
              </dd>
            </div>
            <div>
              <dt>Pool share</dt>
              <dd>{formatPoolShare(position.share)}</dd>
            </div>
          </dl>
          {limit && (
            <p className="pool-caption">
              {`Max per withdrawal: ${limit.lpAmount} LP ≈ ${formatTokenAmounts(limit, pool)}`}
            </p>
          )}
        </>
      )}
    </Card>
  );
}
