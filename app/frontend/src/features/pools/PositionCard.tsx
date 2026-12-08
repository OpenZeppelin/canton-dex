import type { PoolSummary } from '@canton-dex/client';
import { Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { useId } from 'react';
import { ErrorBanner } from '../../app/async';
import { DefinitionList } from './DefinitionList';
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
  const rows: readonly (readonly [string, string])[] | undefined = position && [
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
        {rows && <DefinitionList rows={rows} valueClassName="tabular-nums" />}
      </CardContent>
    </Card>
  );
}
