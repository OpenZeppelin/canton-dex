import { RefreshCw } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import type { PoolMarketPreview as MarketPreview } from '@canton-dex/client';
import { useDemoApi, useDexClient } from '../../app/runtime';
import { useAsync } from '../../app/useAsync';
import { formatDecimal, isZeroAmount } from '../../lib/decimal';
import { formatDateTime, formatFeeBps, trimDecimal } from '../../lib/labels';
import { priceChart } from './priceChart';
import './pool-market-preview.css';

const REFRESH_INTERVAL_MS = 30_000;
const MIN_TREND_SPAN_MS = 24 * 60 * 60 * 1_000;
const UNAVAILABLE = 'Unavailable';

function Unavailable() {
  return (
    <span title={UNAVAILABLE}>
      <span aria-hidden="true">—</span>
      <span className="sr-only">{UNAVAILABLE}</span>
    </span>
  );
}

function tvl(value: string | null) {
  if (value === null) return <Unavailable />;
  const rounded = formatDecimal(value, { maxFractionDigits: 2 });
  return rounded === '0.00' && !isZeroAmount(value) ? '<$0.01' : `$${rounded}`;
}

export function PoolMarketPreview({
  poolId,
  renderHeader,
}: {
  poolId: string;
  renderHeader?: (snapshot: MarketPreview | undefined) => ReactNode;
}) {
  const client = useDexClient();
  const demo = useDemoApi();
  const chartId = useId();
  const summary = useAsync((signal) => client.pools.marketPreview(poolId, { signal }), [client, poolId], {
    enabled: !demo,
    pollWhile: () => true,
    intervalMs: REFRESH_INTERVAL_MS,
    retryInitialError: true,
  });
  const history = useAsync((signal) => client.pools.marketSparkline(poolId, { signal }), [client, poolId], {
    enabled: !demo,
    pollWhile: () => true,
    intervalMs: REFRESH_INTERVAL_MS,
    retryInitialError: true,
  });

  if (demo) return renderHeader?.(undefined) ?? null;

  const chart = priceChart(history.data?.items ?? [], {
    window: history.data ? { from: history.data.from, to: history.data.to } : undefined,
    minRelativeRange: '0.01',
  });
  const hasTrend =
    chart !== null &&
    chart.points.length > 1 &&
    Date.parse(chart.last.at) - Date.parse(chart.first.at) >= MIN_TREND_SPAN_MS;
  const failed = summary.error !== undefined || history.error !== undefined;
  const unit = summary.data ? `${summary.data.quoteInstrument.id} per ${summary.data.baseInstrument.id}` : '';
  const loading = summary.loading && summary.data === undefined;
  const loadingHistory = history.loading && history.data === undefined;
  const missing = loading ? <span aria-hidden="true">—</span> : <Unavailable />;

  return (
    <>
      {renderHeader?.(summary.data)}
      <div className="pool-market-preview">
        {loading ? (
          <span className="sr-only" role="status">
            Loading pool market data
          </span>
        ) : null}
        <dl className="pool-market-preview-metrics" aria-busy={loading}>
          <div>
            <dt>Fee</dt>
            <dd>{summary.data ? formatFeeBps(summary.data.feeBps) : missing}</dd>
          </div>
          <div>
            <dt>TVL</dt>
            <dd>{summary.data ? tvl(summary.data.tvlUsd) : missing}</dd>
          </div>
        </dl>
        {failed ? (
          <button
            type="button"
            className="pool-market-preview-retry"
            title="Refresh market data"
            aria-label="Refresh market data"
            disabled={summary.loading || history.loading}
            onClick={() => {
              if (summary.error) summary.reload();
              if (history.error) history.reload();
            }}
          >
            <RefreshCw size={14} aria-hidden="true" />
          </button>
        ) : null}
        {hasTrend || loadingHistory ? (
          <div className="pool-market-preview-chart">
            {hasTrend ? (
              <>
                <span className="pool-market-preview-caption">Price · 7D</span>
                <svg
                  viewBox={`0 0 ${chart.width} ${chart.height}`}
                  preserveAspectRatio="none"
                  role="img"
                  aria-labelledby={chartId}
                  aria-describedby={`${chartId}-values`}
                >
                  <title id={chartId}>Price, last 7 days</title>
                  <desc id={`${chartId}-values`}>
                    First {trimDecimal(chart.first.spotPrice)} {unit} at {formatDateTime(chart.first.at)}, last{' '}
                    {trimDecimal(chart.last.spotPrice)} {unit} at {formatDateTime(chart.last.at)}.
                  </desc>
                  <polyline
                    points={chart.line}
                    fill="none"
                    stroke="var(--primary)"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  );
}
