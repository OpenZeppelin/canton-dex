import type { PoolSummary } from '@canton-dex/client';
import { Card } from '@openzeppelin/ui-components';
import type { CSSProperties, ReactNode } from 'react';
import {
  findCirculatingSupply,
  findPoolValue,
  formatPoolReserve,
  formatSummaryAmount,
  formatValueShare,
  unavailableLabel,
} from './helpers';

/** The hue of a token's part of the composition bar, the same for the token in every pool. */
function getTokenHue(symbol: string) {
  let hash = 2166136261;
  for (let index = 0; index < symbol.length; index += 1) {
    hash ^= symbol.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 360;
}

/**
 * A summary amount, with the exact amount on hover, or `Unavailable` without one. `padWhole` gives a whole amount two
 * decimal places, as the trader's figures have.
 */
function SummaryAmount({ amount, padWhole = false }: { amount: string | null | undefined; padWhole?: boolean }) {
  if (amount === null || amount === undefined) return <>{unavailableLabel}</>;
  return <span title={amount}>{formatSummaryAmount(amount, { padWhole })}</span>;
}

function PoolMetric({
  label,
  amount,
  unit,
  note,
}: {
  label: string;
  amount: string | null | undefined;
  unit: string;
  note?: string;
}) {
  const known = amount !== null && amount !== undefined;
  return (
    <Card className="pool-metric">
      <dl>
        <dt className="pool-metric-label">{label}</dt>
        <dd className="pool-metric-value">
          <SummaryAmount amount={amount} padWhole />
          {known && <span className="pool-unit"> {unit}</span>}
        </dd>
        {known && note && <dd className="pool-metric-note">{note}</dd>}
      </dl>
    </Card>
  );
}

function PoolFigureRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="pool-figure-row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/**
 * The pool's value, spot price and LP token value, its reserves and their share of the value, and its LP supply. The
 * value is in the quote token at the pool's own spot price. The value and the prices have two decimal places, as the
 * trader sees them, and each reserve has every decimal place the venue reports. After a failed read of the pools, or
 * while the pool state is unavailable, nothing from the pool state shows.
 */
export function PoolOverviewTab({ pool, unavailable }: { pool: PoolSummary; unavailable: boolean }) {
  const { baseSymbol, quoteSymbol, lpSymbol } = pool;
  const reserves = unavailable ? null : pool.reserves;
  const value = findPoolValue(reserves);
  const share = value && formatValueShare(value.reserveValue, value.totalValue);
  const sides = [
    { side: 'base', symbol: baseSymbol, reserve: reserves?.baseReserve },
    { side: 'quote', symbol: quoteSymbol, reserve: reserves?.quoteReserve },
  ] as const;

  return (
    <div className="pool-overview">
      <div className="pool-metric-grid">
        <PoolMetric label="Total value locked" amount={value?.totalValue} unit={quoteSymbol} />
        <PoolMetric
          label="Spot price"
          amount={unavailable ? null : pool.spotPrice}
          unit={quoteSymbol}
          note={`per ${baseSymbol}`}
        />
        <PoolMetric label="LP token value" amount={value?.lpTokenValue} unit={quoteSymbol} note="per LP token" />
      </div>
      <div className="pool-overview-columns">
        <Card className="pool-panel">
          <h2>Reserves</h2>
          <dl className="pool-figure-list">
            {sides.map(({ side, symbol, reserve }) => (
              <PoolFigureRow key={side} label={`${symbol} reserve`}>
                <span className="pool-reserve">{formatPoolReserve(reserve, symbol)}</span>
              </PoolFigureRow>
            ))}
          </dl>
          <div className="pool-composition">
            <h3>Composition by value</h3>
            {share ? (
              <>
                <div className="pool-composition-bar" aria-hidden="true">
                  {sides.map(({ side, symbol }) => (
                    <span
                      key={side}
                      style={{ width: share, '--token-hue': getTokenHue(symbol) } as CSSProperties}
                    />
                  ))}
                </div>
                <p className="pool-composition-labels">
                  <span>
                    {share} {baseSymbol}
                  </span>
                  <span>
                    {share} {quoteSymbol}
                  </span>
                </p>
              </>
            ) : (
              <p className="pool-muted">{unavailableLabel}</p>
            )}
          </div>
        </Card>
        <Card className="pool-panel">
          <h2>LP token</h2>
          <dl className="pool-lp-supply">
            <dt>Total supply</dt>
            <dd className="pool-lp-total">
              <SummaryAmount amount={reserves?.lpTokenSupply} />
            </dd>
            <dd>
              <code className="pool-lp-symbol">{lpSymbol}</code>
            </dd>
          </dl>
          <dl className="pool-figure-list pool-figure-list-ruled">
            <PoolFigureRow label="Locked supply">
              <SummaryAmount amount={reserves?.lockedSupply} />
            </PoolFigureRow>
            <PoolFigureRow label="Circulating supply">
              <SummaryAmount amount={reserves && findCirculatingSupply(reserves)} />
            </PoolFigureRow>
          </dl>
        </Card>
      </div>
    </div>
  );
}
