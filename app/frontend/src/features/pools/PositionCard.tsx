import type { PoolSummary, Position } from '@canton-dex/client';
import { Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { useId } from 'react';
import { ErrorBanner } from '../../app/async';
import { formatPoolShare, positionLoadErrorMessage } from './helpers';

/** The trader's LP tokens in the open pool, the share of the pool they stand for and what they redeem to today. */
export function PositionCard({
  pool,
  position,
  loaded,
  error,
  onRetry,
}: {
  pool: PoolSummary;
  position: Position | undefined;
  /** False until the first read of the positions succeeds. */
  loaded: boolean;
  error: Error | undefined;
  onRetry: () => void;
}) {
  const headingId = useId();
  const rows = position && [
    [
      'LP tokens',
      position.lpLocked === '0' ? position.lpAvailable : `${position.lpAvailable} + ${position.lpLocked} locked`,
    ],
    ['Pool share', formatPoolShare(position.share)],
    [
      'Redeems to',
      `${position.redemption.baseAmount} ${pool.baseSymbol} + ${position.redemption.quoteAmount} ${pool.quoteSymbol}`,
    ],
  ];
  return (
    <Card role="group" aria-labelledby={headingId} className="min-w-0">
      <CardHeader className="border-b border-border py-5">
        <h2 id={headingId}>Your position</h2>
      </CardHeader>
      <CardContent className="grid gap-3">
        <ErrorBanner error={error} title={positionLoadErrorMessage} onRetry={onRetry} size="compact" />
        {!error &&
          !position &&
          (loaded ? <p>No LP tokens in this pool.</p> : <p role="status">Loading your position…</p>)}
        {rows && (
          <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-5 gap-y-2 text-sm">
            {rows.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="pool-caption">{label}</dt>
                <dd className="wrap-anywhere tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        )}
      </CardContent>
    </Card>
  );
}
