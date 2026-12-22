import type { PoolSummary } from '@canton-dex/client';
import { Button, Card } from '@openzeppelin/ui-components';
import { ArrowRight } from 'lucide-react';
import { useId } from 'react';
import { findPoolValue, getPoolAccessStatus, toQuoteValue, unavailableLabel, type PositionRead } from './helpers';
import { PoolAccessBadge } from './PoolAccessBadge';
import { PoolSpotPrice } from './PoolSpotPrice';
import { SummaryFigure } from './SummaryFigure';

/**
 * What the trader's LP tokens in the pool are worth in its quote token: what they redeem to, with the base payout at
 * the spot price. A failed read, an unknown position or an unknown spot price shows `Unavailable`, never a zero.
 */
function PositionSummary({
  positionRead,
  spotPrice,
  quoteSymbol,
}: {
  positionRead: PositionRead;
  spotPrice: string | null;
  quoteSymbol: string;
}) {
  if (positionRead.outcome === 'loading') return <>Loading…</>;
  if (positionRead.outcome !== 'current') return <>{unavailableLabel}</>;
  const { position } = positionRead;
  if (!position) return <>No LP tokens</>;
  if (spotPrice === null) return <>{unavailableLabel}</>;
  return <SummaryFigure amount={toQuoteValue(position.redemption, spotPrice)} unit={quoteSymbol} approximate />;
}

/**
 * One pool in the trader's catalogue: its pair, the trader's access, its spot price, value and the trader's position. A
 * click anywhere on the card opens the pool, and so does the View pool button, which keyboard users reach. After a
 * failed read of the pools, the card shows no access and no figure from the pool state.
 */
export function TraderPoolCard({
  pool,
  unavailable,
  positionRead,
  onOpen,
}: {
  pool: PoolSummary;
  unavailable: boolean;
  positionRead: PositionRead;
  onOpen: () => void;
}) {
  const nameId = useId();
  const { baseSymbol, quoteSymbol } = pool;
  const spotPrice = unavailable ? null : pool.spotPrice;
  const value = findPoolValue(unavailable ? null : pool.reserves);

  return (
    <Card role="group" aria-labelledby={nameId} className="pool-overview-card trader-pool-card" onClick={onOpen}>
      <div className="trader-pool-card-heading">
        <h2 id={nameId}>{pool.name}</h2>
        <PoolAccessBadge status={getPoolAccessStatus(pool, unavailable)} />
      </div>
      <PoolSpotPrice spotPrice={spotPrice} baseSymbol={baseSymbol} quoteSymbol={quoteSymbol} />
      <dl className="trader-pool-rows">
        <div>
          <dt>TVL</dt>
          <dd>{value ? <SummaryFigure amount={value.totalValue} unit={quoteSymbol} /> : unavailableLabel}</dd>
        </div>
        <div>
          <dt>Your position</dt>
          <dd>
            <PositionSummary positionRead={positionRead} spotPrice={spotPrice} quoteSymbol={quoteSymbol} />
          </dd>
        </div>
      </dl>
      <div className="pool-overview-card-footer">
        <Button
          type="button"
          variant="link"
          className="pool-view-button"
          aria-label={`View pool ${pool.name}`}
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
        >
          View pool
          <ArrowRight aria-hidden="true" />
        </Button>
      </div>
    </Card>
  );
}
