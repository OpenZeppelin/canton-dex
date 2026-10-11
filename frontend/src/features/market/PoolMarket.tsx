import { useId, type ReactNode } from 'react';
import { useDexClient } from '../../app/runtime';
import { useAsync } from '../../app/useAsync';
import { formatDecimal, isZeroAmount } from '../../lib/decimal';
import { formatDateTime, formatFeeBps } from '../../lib/labels';
import { Card, CardHeader } from '../../ui/Card';
import { AsyncSection } from '../../ui/States';
import { TokenPair } from '../../ui/TokenLogo';
import { priceChart } from './priceChart';
import './market.css';

const HISTORY_LIMIT = 100;
const REFRESH_INTERVAL_MS = 30_000;
const UNAVAILABLE = 'Unavailable';
const chartDate = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
function metric(value: string | null, unit: 'usd' | 'percent') {
  if (value === null) return <Unavailable />;
  const rounded = formatDecimal(value, { maxFractionDigits: 2 });
  if (rounded === '0.00' && !isZeroAmount(value)) return unit === 'usd' ? '<$0.01' : '<0.01%';
  return unit === 'usd' ? `$${rounded}` : `${rounded}%`;
}

function Unavailable() {
  return (
    <span title={UNAVAILABLE}>
      <span aria-hidden="true">—</span>
      <span className="sr-only">{UNAVAILABLE}</span>
    </span>
  );
}

function marketNumber(value: string, fractionDigits = 4) {
  const leadingZeros = /^0\.(0*)/.exec(value)?.[1]?.length ?? 0;
  return formatDecimal(value, {
    minFractionDigits: 0,
    maxFractionDigits: Math.max(fractionDigits, leadingZeros + 2),
  });
}

function chartLabels(low: string, high: string) {
  const maxDigits = Math.max(2, low.split('.')[1]?.length ?? 0, high.split('.')[1]?.length ?? 0);
  let digits = 2;
  while (low !== high && digits < maxDigits && marketNumber(low, digits) === marketNumber(high, digits)) digits += 1;
  return { low: marketNumber(low, digits), high: marketNumber(high, digits) };
}

export function PoolMarket({
  poolId,
  title = 'Pool overview',
  actions,
  status,
  initialPrice,
}: {
  poolId: string;
  title?: string;
  actions?: ReactNode;
  status?: ReactNode;
  initialPrice?: string;
}) {
  const client = useDexClient();
  const chartId = useId();
  const market = useAsync(
    async (signal) => {
      const [summary, history] = await Promise.all([
        client.pools.market(poolId, { signal }),
        client.pools.marketHistory(poolId, { limit: HISTORY_LIMIT }, { signal }),
      ]);
      return { summary, history };
    },
    [client, poolId],
    { pollWhile: () => true, intervalMs: REFRESH_INTERVAL_MS, retryInitialError: true },
  );

  return (
    <Card className="market-panel">
      <CardHeader title={title} actions={actions} />
      {status ? <div className="market-status">{status}</div> : null}
      <AsyncSection result={market} label="Loading pool market data">
        {({ summary, history }) => {
          const base = summary.baseInstrument.id;
          const quote = summary.quoteInstrument.id;
          const chart = priceChart(history.items);
          const scale = chart ? chartLabels(chart.low, chart.high) : null;
          const price = summary.spotPrice ?? initialPrice;
          return (
            <div className="market-body">
              <div className="market-pair">
                <TokenPair
                  tokens={[
                    { symbol: base, seed: `${summary.baseInstrument.admin}:${base}` },
                    { symbol: quote, seed: `${summary.quoteInstrument.admin}:${quote}` },
                  ]}
                />
                <div>
                  <strong>
                    {base} / {quote}
                  </strong>
                  <span>Fee {formatFeeBps(summary.feeBps)}</span>
                </div>
              </div>
              <div className="market-price">
                <span>{summary.spotPrice === null && initialPrice ? 'Initial price' : 'Current price'}</span>
                <strong title={price}>
                  {price ? marketNumber(price) : <Unavailable />}
                  {price ? (
                    <small>
                      {quote} / {base}
                    </small>
                  ) : null}
                </strong>
              </div>
              <dl className="market-metrics">
                <div>
                  <dt>TVL</dt>
                  <dd>{metric(summary.tvlUsd, 'usd')}</dd>
                </div>
                <div>
                  <dt>24h volume</dt>
                  <dd>{metric(summary.window24h.volumeUsd, 'usd')}</dd>
                </div>
                <div>
                  <dt>24h fees</dt>
                  <dd>{metric(summary.window24h.feesUsd, 'usd')}</dd>
                </div>
                <div>
                  <dt>Est. fee APR</dt>
                  <dd>{metric(summary.aprEstimated, 'percent')}</dd>
                </div>
              </dl>
              <div className="market-chart">
                <div className="market-chart-heading">
                  <h3>Price history</h3>
                  <span>
                    {quote} / {base}
                  </span>
                </div>
                {chart ? (
                  <>
                    <div className="market-chart-plot">
                      <div className="market-chart-scale" data-flat={chart.high === chart.low} aria-hidden="true">
                        <span title={chart.high}>{scale!.high}</span>
                        {chart.high !== chart.low ? <span title={chart.low}>{scale!.low}</span> : null}
                      </div>
                      <svg
                        viewBox={`0 0 ${chart.width} ${chart.height}`}
                        preserveAspectRatio="none"
                        role="img"
                        aria-labelledby={chartId}
                        aria-describedby={`${chartId}-values`}
                      >
                        <title id={chartId}>
                          {quote} per {base}, from {formatDateTime(chart.first.at)} to {formatDateTime(chart.last.at)}
                        </title>
                        <desc id={`${chartId}-values`}>
                          First {marketNumber(chart.first.spotPrice)}, last {marketNumber(chart.last.spotPrice)}, low{' '}
                          {marketNumber(chart.low)}, high {marketNumber(chart.high)}.
                        </desc>
                        <polyline
                          points={chart.line}
                          fill="none"
                          stroke="var(--primary)"
                          strokeWidth="3"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          vectorEffect="non-scaling-stroke"
                        />
                        {chart.points.length === 1 ? (
                          <line
                            x1={chart.width / 2}
                            x2={chart.width / 2}
                            y1={chart.height / 2}
                            y2={chart.height / 2}
                            stroke="var(--primary)"
                            strokeWidth="10"
                            strokeLinecap="round"
                            vectorEffect="non-scaling-stroke"
                          />
                        ) : null}
                      </svg>
                    </div>
                    <div className="market-chart-dates">
                      <span title={formatDateTime(chart.first.at)}>{chartDate.format(new Date(chart.first.at))}</span>
                      <span title={formatDateTime(chart.last.at)}>{chartDate.format(new Date(chart.last.at))}</span>
                    </div>
                  </>
                ) : (
                  <p>No price history</p>
                )}
              </div>
              <dl className="market-reserves">
                <div>
                  <dt>{base} reserve</dt>
                  <dd title={summary.baseReserve}>
                    {marketNumber(summary.baseReserve)} <small>{base}</small>
                  </dd>
                </div>
                <div>
                  <dt>{quote} reserve</dt>
                  <dd title={summary.quoteReserve}>
                    {marketNumber(summary.quoteReserve)} <small>{quote}</small>
                  </dd>
                </div>
                <div>
                  <dt>LP supply</dt>
                  <dd title={summary.lpTokenSupply}>{marketNumber(summary.lpTokenSupply)}</dd>
                </div>
              </dl>
            </div>
          );
        }}
      </AsyncSection>
    </Card>
  );
}
