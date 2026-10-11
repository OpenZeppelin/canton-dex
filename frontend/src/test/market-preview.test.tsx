import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PoolMarketPreview as MarketPreview, PoolMarketSparkline } from '@canton-dex/client';
import { describe, expect, it, vi } from 'vitest';
import { DexProvider } from '../app/runtime';
import { PoolMarketPreview } from '../features/market/PoolMarketPreview';
import { priceChart } from '../features/market/priceChart';
import { createFixtureBackend } from '../mocks/client';
import { keycloakSession, testClient } from './clients';
import { BTC, POOL, TRADER, USDC } from './venue-fixtures';

const FROM = '2026-10-03T12:00:00Z';
const TO = '2026-10-10T12:00:00Z';

function summary(overrides: Partial<MarketPreview> = {}): MarketPreview {
  return {
    poolId: POOL.poolId,
    baseInstrument: BTC,
    quoteInstrument: USDC,
    feeBps: '30',
    asOf: TO,
    tvlUsd: '600000',
    ...overrides,
  };
}

function sparkline(
  items: PoolMarketSparkline['items'] = [
    { at: FROM, spotPrice: '59000.0000000000' },
    { at: TO, spotPrice: '61000.0000000000' },
  ],
): PoolMarketSparkline {
  return { poolId: POOL.poolId, from: FROM, to: TO, items };
}

function show(client: ReturnType<typeof testClient>) {
  render(
    <DexProvider client={client} session={keycloakSession(TRADER)}>
      <PoolMarketPreview poolId={POOL.poolId} />
    </DexProvider>,
  );
  return userEvent.setup();
}

function metric(label: string) {
  return screen.getByText(label, { selector: 'dt' }).nextElementSibling! as HTMLElement;
}

describe('pool catalogue market preview', () => {
  it('announces loading instead of reporting unavailable values before the first read completes', async () => {
    let resolve!: (value: MarketPreview) => void;
    show(
      testClient({
        pools: {
          marketPreview: () =>
            new Promise<MarketPreview>((done) => {
              resolve = done;
            }),
          marketSparkline: async () => sparkline([]),
        },
      }),
    );

    expect(screen.getByRole('status')).toHaveTextContent('Loading pool market data');
    const metrics = metric('Fee').closest('dl')!;
    expect(metrics).toHaveAttribute('aria-busy', 'true');
    expect(metric('Fee')).toHaveTextContent('—');
    expect(metric('TVL')).toHaveTextContent('—');
    expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
    act(() => {
      resolve(summary({ tvlUsd: null, asOf: null }));
    });

    await screen.findByText('30 bps');
    expect(metrics).toHaveAttribute('aria-busy', 'false');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(within(metric('TVL')).getByTitle('Unavailable')).toHaveAccessibleName('Unavailable');
  });

  it('reads the summary and seven-day sparkline for the actual pool, keeping only Fee and TVL visible', async () => {
    const marketPreview = vi.fn().mockResolvedValue(summary({ feeBps: '12.5000000000', tvlUsd: '12345.6789' }));
    const market = vi.fn();
    const marketSparkline = vi.fn().mockResolvedValue(sparkline());
    const marketHistory = vi.fn();
    show(testClient({ pools: { marketPreview, market, marketSparkline, marketHistory } }));

    await screen.findByText('$12,345.68');
    expect(metric('Fee')).toHaveTextContent('12.5 bps');
    expect(screen.getAllByRole('term')).toHaveLength(2);
    expect(marketPreview).toHaveBeenCalledWith(POOL.poolId, { signal: expect.any(AbortSignal) });
    expect(marketSparkline).toHaveBeenCalledWith(POOL.poolId, { signal: expect.any(AbortSignal) });
    expect(marketHistory).not.toHaveBeenCalled();
    expect(market).not.toHaveBeenCalled();
    const chart = await screen.findByRole('img', { name: 'Price, last 7 days' });
    expect(chart).toHaveAccessibleDescription(/First 59000 USDC per BTC at .*, last 61000 USDC per BTC at /);
    expect(chart.querySelectorAll('polyline')).toHaveLength(1);
    expect(chart.querySelector('line, text, circle')).toBeNull();
    expect(screen.queryByText(/demo|valuation|Price history|APR|24h volume/i)).not.toBeInTheDocument();
  });

  it('uses an accessible missing TVL rather than deriving USD from token reserves or pool price', async () => {
    show(
      testClient({
        pools: { marketPreview: async () => summary({ tvlUsd: null }), marketSparkline: async () => sparkline() },
      }),
    );

    await screen.findByText('30 bps');
    expect(within(metric('TVL')).getByTitle('Unavailable')).toHaveAccessibleName('Unavailable');
    expect(within(metric('TVL')).getByText('—')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByText(/\$600,000|\$300,000|\$60,000/)).not.toBeInTheDocument();
    expect(await screen.findByRole('img', { name: 'Price, last 7 days' })).toBeInTheDocument();
  });

  it.each([
    { label: 'no observations', items: [] },
    { label: 'one observation', items: [{ at: TO, spotPrice: '60000' }] },
  ])('does not invent a trend for $label', async ({ items }) => {
    const marketSparkline = vi.fn().mockResolvedValue(sparkline(items));
    show(testClient({ pools: { marketPreview: async () => summary(), marketSparkline } }));

    await screen.findByText('$600,000.00');
    await waitFor(() => expect(marketSparkline).toHaveBeenCalledOnce());
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    await waitFor(() => expect(document.querySelector('.pool-market-preview-chart')).toBeNull());
    expect(document.querySelector('polyline')).toBeNull();
    expect(screen.queryByText(/No price history|not enough|unavailable history/i)).not.toBeInTheDocument();
  });

  it.each([
    { label: 'one hour', firstAt: '2026-10-10T11:00:00Z' },
    { label: 'just below one day', firstAt: '2026-10-09T12:00:01Z' },
  ])('hides a sparse trend covering $label without leaving an empty chart region', async ({ firstAt }) => {
    show(
      testClient({
        pools: {
          marketPreview: async () => summary(),
          marketSparkline: async () =>
            sparkline([
              { at: firstAt, spotPrice: '59000' },
              { at: TO, spotPrice: '61000' },
            ]),
        },
      }),
    );

    await screen.findByText('$600,000.00');
    await waitFor(() => expect(document.querySelector('.pool-market-preview-chart')).toBeNull());
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.queryByText('Price · 7D')).not.toBeInTheDocument();
    expect(metric('Fee')).toHaveTextContent('30 bps');
    expect(metric('TVL')).toHaveTextContent('$600,000.00');
  });

  it('shows a trend covering exactly one day in its real position within the seven-day window', async () => {
    show(
      testClient({
        pools: {
          marketPreview: async () => summary(),
          marketSparkline: async () =>
            sparkline([
              { at: '2026-10-09T12:00:00Z', spotPrice: '59000' },
              { at: TO, spotPrice: '61000' },
            ]),
        },
      }),
    );

    const chart = await screen.findByRole('img', { name: 'Price, last 7 days' });
    expect(screen.getByText('Price · 7D')).toBeInTheDocument();
    expect(chart.querySelector('polyline')).toHaveAttribute('points', '540,188 628,12');
    expect(chart).toHaveAccessibleDescription(/First 59000 USDC per BTC at .*, last 61000 USDC per BTC at /);
  });

  it('keeps metrics if the chart fails and retries only that failed read', async () => {
    const marketPreview = vi.fn().mockResolvedValue(summary());
    const marketSparkline = vi
      .fn()
      .mockRejectedValueOnce(new Error('History unavailable'))
      .mockResolvedValue(sparkline());
    const user = show(testClient({ pools: { marketPreview, marketSparkline } }));

    const retry = await screen.findByRole('button', { name: 'Refresh market data' });
    expect(metric('Fee')).toHaveTextContent('30 bps');
    expect(metric('TVL')).toHaveTextContent('$600,000.00');
    expect(screen.queryByText('History unavailable')).not.toBeInTheDocument();
    await user.click(retry);
    expect(await screen.findByRole('img', { name: 'Price, last 7 days' })).toBeInTheDocument();
    expect(marketPreview).toHaveBeenCalledOnce();
    expect(marketSparkline).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Refresh market data' })).not.toBeInTheDocument();
  });

  it('keeps real history visible while summary loading fails', async () => {
    show(
      testClient({
        pools: {
          marketPreview: async () => {
            throw new Error('Summary unavailable');
          },
          marketSparkline: async () => sparkline(),
        },
      }),
    );

    expect(await screen.findByRole('img', { name: 'Price, last 7 days' })).toBeInTheDocument();
    expect(within(metric('Fee')).getByTitle('Unavailable')).toHaveAccessibleName('Unavailable');
    expect(within(metric('TVL')).getByTitle('Unavailable')).toHaveAccessibleName('Unavailable');
    expect(await screen.findByRole('button', { name: 'Refresh market data' })).toBeInTheDocument();
  });

  it('retains previously loaded values when a later refresh fails independently', async () => {
    const marketPreview = vi
      .fn()
      .mockResolvedValueOnce(summary())
      .mockRejectedValue(new Error('Summary refresh failed'));
    const marketSparkline = vi
      .fn()
      .mockResolvedValueOnce(sparkline())
      .mockResolvedValue(
        sparkline([
          { at: FROM, spotPrice: '59000' },
          { at: TO, spotPrice: '62000' },
        ]),
      );
    show(testClient({ pools: { marketPreview, marketSparkline } }));
    await screen.findByText('$600,000.00');
    await screen.findByRole('img', { name: 'Price, last 7 days' });

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await screen.findByRole('button', { name: 'Refresh market data' });
    expect(metric('TVL')).toHaveTextContent('$600,000.00');
    expect(screen.getByRole('img', { name: 'Price, last 7 days' })).toHaveAccessibleDescription(
      /last 62000 USDC per BTC at /,
    );
  });

  it('never fetches or invents market values for the explicit demo world', async () => {
    const backend = createFixtureBackend({ latencyMs: 0 });
    const identity = (await backend.controls.listIdentities())[0]!;
    const bound = backend.clientFor(identity.accountId)!;
    const marketPreview = vi.fn();
    const marketSparkline = vi.fn();
    const client = testClient({ pools: { marketPreview, marketSparkline } });
    const { container } = render(
      <DexProvider client={client} demo={bound.demo} session={{ mode: 'demo', current: TRADER, loading: false }}>
        <PoolMarketPreview poolId={POOL.poolId} />
      </DexProvider>,
    );

    expect(container).toBeEmptyDOMElement();
    expect(marketPreview).not.toHaveBeenCalled();
    expect(marketSparkline).not.toHaveBeenCalled();
  });

  it('passes the loaded token identifiers to a sibling card header without another read', async () => {
    const snapshot = summary({
      baseInstrument: { admin: 'base-issuer', id: 'TOKEN-A' },
      quoteInstrument: { admin: 'quote-issuer', id: 'TOKEN-B' },
    });
    const marketPreview = vi.fn().mockResolvedValue(snapshot);
    const client = testClient({ pools: { marketPreview, marketSparkline: async () => sparkline([]) } });
    const renderHeader = vi.fn((value: MarketPreview | undefined) => (
      <h2>{value ? `${value.baseInstrument.id} / ${value.quoteInstrument.id}` : 'Pool'}</h2>
    ));
    const { container } = render(
      <DexProvider client={client} session={keycloakSession(TRADER)}>
        <PoolMarketPreview poolId={POOL.poolId} renderHeader={renderHeader} />
      </DexProvider>,
    );

    const heading = await screen.findByRole('heading', { name: 'TOKEN-A / TOKEN-B' });
    expect(renderHeader).toHaveBeenCalledWith(undefined);
    expect(renderHeader).toHaveBeenLastCalledWith(snapshot);
    expect(container.querySelector('.pool-market-preview')?.previousElementSibling).toBe(heading);
    expect(marketPreview).toHaveBeenCalledOnce();
  });

  it('keeps the supplied card header in demo mode without reading or rendering market data', async () => {
    const backend = createFixtureBackend({ latencyMs: 0 });
    const identity = (await backend.controls.listIdentities())[0]!;
    const bound = backend.clientFor(identity.accountId)!;
    const marketPreview = vi.fn();
    const marketSparkline = vi.fn();
    const renderHeader = vi.fn(() => <h2>Demo pool</h2>);
    const { container } = render(
      <DexProvider
        client={testClient({ pools: { marketPreview, marketSparkline } })}
        demo={bound.demo}
        session={{ mode: 'demo', current: TRADER, loading: false }}
      >
        <PoolMarketPreview poolId={POOL.poolId} renderHeader={renderHeader} />
      </DexProvider>,
    );

    expect(screen.getByRole('heading', { name: 'Demo pool' })).toBeInTheDocument();
    expect(renderHeader).toHaveBeenCalledWith(undefined);
    expect(container.querySelector('.pool-market-preview')).toBeNull();
    expect(marketPreview).not.toHaveBeenCalled();
    expect(marketSparkline).not.toHaveBeenCalled();
  });

  it('reserves chart space only while the first history read is unresolved', async () => {
    let resolve!: (value: PoolMarketSparkline) => void;
    show(
      testClient({
        pools: {
          marketPreview: async () => summary(),
          marketSparkline: () =>
            new Promise<PoolMarketSparkline>((done) => {
              resolve = done;
            }),
        },
      }),
    );

    await screen.findByText('30 bps');
    expect(document.querySelector('.pool-market-preview-chart')).toBeInTheDocument();
    act(() => {
      resolve(sparkline([]));
    });
    await waitFor(() => expect(document.querySelector('.pool-market-preview-chart')).toBeNull());
    expect(metric('Fee')).toHaveTextContent('30 bps');
    expect(metric('TVL')).toHaveTextContent('$600,000.00');
  });
});

describe('catalogue sparkline scale', () => {
  it('leaves the unobserved six days empty instead of stretching the last day across a seven-day window', () => {
    const chart = priceChart(
      [
        { at: '2026-10-09T12:00:00Z', spotPrice: '100' },
        { at: TO, spotPrice: '110' },
      ],
      { window: { from: FROM, to: TO }, minRelativeRange: '0.01' },
    )!;
    const coordinates = chart.line.split(' ').map((item) => item.split(',').map(Number));

    expect(coordinates[0]![0]).toBeCloseTo(540);
    expect(coordinates[1]![0]).toBe(628);
    expect(coordinates[1]![0]! - coordinates[0]![0]!).toBeCloseTo((640 - 24) / 7);
    expect(chart.first.at).toBe('2026-10-09T12:00:00Z');
    expect(chart.last.at).toBe(TO);
  });

  it('shows a tiny real movement close to the center while preserving the exact observed prices', () => {
    const chart = priceChart(
      [
        { at: FROM, spotPrice: '100.0000000000' },
        { at: TO, spotPrice: '100.0001000000' },
      ],
      { window: { from: FROM, to: TO }, minRelativeRange: '0.01' },
    )!;
    const heights = chart.line.split(' ').map((item) => Number(item.split(',')[1]));

    expect(heights[0]! - heights[1]!).toBeCloseTo(0.0176, 4);
    expect(heights.every((height) => height > 99.9 && height < 100.1)).toBe(true);
    expect(chart.low).toBe('100');
    expect(chart.high).toBe('100.0001');
    expect(chart.last.spotPrice).toBe('100.0001000000');
  });

  it('preserves the quiet scale when prices exceed floating-point precision', () => {
    const chart = priceChart(
      [
        { at: FROM, spotPrice: '1000000000000000000000000000.0000000001' },
        { at: TO, spotPrice: '1000000000000000000000000000.0000000002' },
      ],
      { window: { from: FROM, to: TO }, minRelativeRange: '0.01' },
    )!;

    expect(chart.low).not.toBe(chart.high);
    expect(chart.line.split(' ').every((item) => Math.abs(Number(item.split(',')[1]) - 100) < 0.001)).toBe(true);
    expect(chart.last.spotPrice).toBe('1000000000000000000000000000.0000000002');
  });

  it('keeps a larger observed movement inside the plot and excludes values outside the requested window', () => {
    const chart = priceChart(
      [
        { at: '2026-10-02T12:00:00Z', spotPrice: '1000' },
        { at: FROM, spotPrice: '100' },
        { at: TO, spotPrice: '120' },
        { at: '2026-10-11T12:00:00Z', spotPrice: '0' },
      ],
      { window: { from: FROM, to: TO }, minRelativeRange: '0.01' },
    )!;

    expect(chart.points.map((item) => item.spotPrice)).toEqual(['100', '120']);
    expect(chart.line).toBe('12,188 628,12');
    expect(chart.low).toBe('100');
    expect(chart.high).toBe('120');
  });
});
