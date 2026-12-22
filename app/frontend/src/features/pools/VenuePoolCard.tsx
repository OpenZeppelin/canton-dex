import type { PoolSummary } from '@canton-dex/client';
import { Button, Card } from '@openzeppelin/ui-components';
import { ArrowRight } from 'lucide-react';
import { useId } from 'react';
import { findPoolValue, formatPoolReserve, formatSummaryAmount, unavailableLabel } from './helpers';
import { PoolStatusBadge } from './PoolStatusBadge';

/** A card that a link elsewhere brings into view: its element ID, and whether it shows the ring that marks it. */
export interface PoolCardTarget {
  id: string;
  highlighted: boolean;
  /** Ends the mark once the focus moves on. */
  onBlur: () => void;
}

/**
 * One of the venue's pools in the catalogue: its pair, spot price, pause, value and reserves. The spot price and the
 * value have two decimal places, as the trader sees them, and each reserve has every decimal place the venue reports.
 * With `onOpen`, as the operator sees it, a click anywhere on the card opens the pool, and so does the View pool button,
 * which keyboard users reach. Without it, as the DVV sees it, the card only shows the pool. After a failed read of the
 * pools, the card shows no pause and no value from the pool state.
 */
export function VenuePoolCard({
  pool,
  unavailable,
  onOpen,
  target,
}: {
  pool: PoolSummary;
  unavailable: boolean;
  onOpen?: (() => void) | undefined;
  target?: PoolCardTarget | undefined;
}) {
  const nameId = useId();
  const { baseSymbol, quoteSymbol, reserves, spotPrice } = pool;
  const shownReserves = unavailable ? null : reserves;
  const value = findPoolValue(shownReserves);
  const reserveRows = [
    ['base', baseSymbol, shownReserves?.baseReserve],
    ['quote', quoteSymbol, shownReserves?.quoteReserve],
  ] as const;
  const classNames = [
    'pool-overview-card',
    !onOpen && 'pool-overview-card-static',
    target?.highlighted && 'pool-card-highlighted',
  ];

  return (
    <Card
      role="group"
      aria-labelledby={nameId}
      className={classNames.filter(Boolean).join(' ')}
      onClick={onOpen}
      {...(target && { id: target.id, tabIndex: -1, onBlur: target.onBlur })}
    >
      <div className="pool-overview-card-heading">
        <div className="min-w-0 flex-1">
          <h2 id={nameId}>{pool.name}</h2>
          <p className="pool-muted">
            {spotPrice === null || unavailable
              ? 'Spot price unavailable'
              : `1 ${baseSymbol} = ${formatSummaryAmount(spotPrice, { padWhole: true })} ${quoteSymbol}`}
          </p>
        </div>
        <PoolStatusBadge paused={pool.paused} unavailable={unavailable} />
      </div>
      <dl className="pool-overview-card-total">
        <dt>TVL</dt>
        <dd>
          {value ? (
            <>
              <span title={value.totalValue}>{formatSummaryAmount(value.totalValue, { padWhole: true })}</span>{' '}
              <span className="pool-unit">{quoteSymbol}</span>
            </>
          ) : (
            unavailableLabel
          )}
        </dd>
      </dl>
      <dl className="pool-figure-list pool-figure-list-ruled">
        {reserveRows.map(([side, symbol, reserve]) => (
          <div key={side} className="pool-figure-row">
            <dt>{symbol} reserve</dt>
            <dd className="pool-reserve">{formatPoolReserve(reserve, symbol)}</dd>
          </div>
        ))}
      </dl>
      {onOpen && (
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
      )}
    </Card>
  );
}
