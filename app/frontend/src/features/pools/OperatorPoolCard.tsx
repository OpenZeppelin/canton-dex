import type { PoolSummary } from '@canton-dex/client';
import { Button, Card } from '@openzeppelin/ui-components';
import { ArrowRight } from 'lucide-react';
import { useId } from 'react';
import { findPoolValue, formatSummaryAmount } from './helpers';
import { PoolStatusBadge } from './PoolStatusBadge';
import { TokenPair } from './TokenPair';

const unavailableValue = 'Unavailable';

/**
 * One of the operator's pools in the catalogue: its pair, spot price, pause, value and reserves. A click anywhere on the
 * card opens the pool, and so does the View pool button, which keyboard users reach. After a failed read of the pools,
 * the card shows no pause and no value from the pool state.
 */
export function OperatorPoolCard({
  pool,
  unavailable,
  onOpen,
}: {
  pool: PoolSummary;
  unavailable: boolean;
  onOpen: () => void;
}) {
  const nameId = useId();
  const { baseSymbol, quoteSymbol, reserves, spotPrice } = pool;
  const shownReserves = unavailable ? null : reserves;
  const value = findPoolValue(shownReserves);
  const reserveColumns = [
    ['base', baseSymbol, shownReserves?.baseReserve],
    ['quote', quoteSymbol, shownReserves?.quoteReserve],
  ] as const;

  return (
    <Card role="group" aria-labelledby={nameId} className="pool-overview-card" onClick={onOpen}>
      <div className="pool-overview-card-heading">
        <TokenPair baseSymbol={baseSymbol} quoteSymbol={quoteSymbol} />
        <div className="min-w-0 flex-1">
          <h2 id={nameId}>{pool.name}</h2>
          <p className="pool-muted">
            {spotPrice === null || unavailable
              ? 'Spot price unavailable'
              : `1 ${baseSymbol} = ${formatSummaryAmount(spotPrice)} ${quoteSymbol}`}
          </p>
        </div>
        <PoolStatusBadge paused={pool.paused} unavailable={unavailable} />
      </div>
      <dl className="pool-overview-card-figures">
        <div className="pool-overview-card-total">
          <dt>TVL</dt>
          <dd>
            {value ? (
              <>
                <span title={value.totalValue}>{formatSummaryAmount(value.totalValue)}</span>{' '}
                <span className="pool-unit">{quoteSymbol}</span>
              </>
            ) : (
              unavailableValue
            )}
          </dd>
        </div>
        {reserveColumns.map(([side, symbol, reserve]) => (
          <div key={side} className="pool-overview-card-reserve">
            <dt>{symbol} reserve</dt>
            <dd title={reserve}>{reserve === undefined ? unavailableValue : formatSummaryAmount(reserve)}</dd>
          </div>
        ))}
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
