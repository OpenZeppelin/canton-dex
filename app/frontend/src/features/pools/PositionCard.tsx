import type { PoolSummary } from '@canton-dex/client';
import { Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { useId } from 'react';
import { ErrorBanner } from '../../app/async';
import { formatPoolShare, positionLoadErrorMessage, type PositionRead } from './helpers';

/**
 * The trader's LP tokens in the open pool, the share of the pool they stand for and what they redeem to today.
 * Shows them only while the last read is current: a failed read hides an earlier position instead of keeping it.
 */
export function PositionCard({
  pool,
  positionRead,
  onRetry,
}: {
  pool: PoolSummary;
  positionRead: PositionRead;
  onRetry: () => void;
}) {
  const headingId = useId();
  const position = positionRead.outcome === 'current' ? positionRead.position : undefined;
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
        {positionRead.outcome === 'failed' && (
          <ErrorBanner error={positionRead.error} title={positionLoadErrorMessage} onRetry={onRetry} size="compact" />
        )}
        {positionRead.outcome === 'loading' && <p role="status">Loading your position…</p>}
        {positionRead.outcome === 'current' && !position && <p>No LP tokens in this pool.</p>}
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
