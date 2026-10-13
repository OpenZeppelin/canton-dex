import { BACKGROUND_POLL_MS } from '../app/polling';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { PoolMarketHistoryPoint, PoolMarketSummary } from '@canton-dex/client';
import { DexProvider } from '../app/runtime';
import { PoolMarket } from '../features/market/PoolMarket';
import { PoolStatus } from '../features/pools/PoolStatus';
import { formatDateTime } from '../lib/labels';
import { keycloakSession, testClient } from './clients';
import { BTC, PAUSED_AT, POOL, POOL_SUMMARY, TRADER, USDC } from './venue-fixtures';

function summary(overrides: Partial<PoolMarketSummary> = {}): PoolMarketSummary {
  const now = '2026-10-10T00:00:00Z';
  return {
    poolId: POOL.poolId,
    name: POOL.name,
    baseInstrument: BTC,
    quoteInstrument: USDC,
    baseReserve: '5',
    quoteReserve: '300000',
    lpTokenSupply: '1200',
    feeBps: '30',
    spotPrice: '60000',
    stateId: POOL.stateId,
    asOf: now,
    pricing: {
      base: {
        status: 'FRESH',
        price: {
          instrument: BTC,
          usd: '60000',
          source: 'coingecko:bitcoin',
          observedAt: now,
          expiresAt: '9999-12-31T00:00:00Z',
        },
      },
      quote: {
        status: 'FRESH',
        price: {
          instrument: USDC,
          usd: '1',
          source: 'coingecko:usd-coin',
          observedAt: now,
          expiresAt: '9999-12-31T00:00:00Z',
        },
      },
    },
    tvlUsd: '600000',
    window24h: {
      from: '2026-10-09T00:00:00Z',
      to: now,
      valuationBasis: 'CURRENT_PRICES',
      swapCount: 2,
      knownFeeSwapCount: 2,
      baseVolume: '1',
      quoteVolume: '0',
      baseFees: '0.003',
      quoteFees: '0',
      volumeUsd: '60000',
      feesUsd: '180',
    },
    aprEstimated: '10.95',
    coverage: {
      source: 'VENUE_CONFIRMED_SETTLEMENTS',
      historySince: now,
      lastConfirmedAt: now,
      settlementCount: 1,
      backfillPending: false,
    },
    ...overrides,
  };
}

function show(value: PoolMarketSummary, items: readonly PoolMarketHistoryPoint[] = [], initialPrice?: string) {
  const client = testClient({
    pools: {
      market: async () => value,
      marketHistory: async () => ({
        poolId: value.poolId,
        items,
        nextCursor: null,
      }),
    },
  });
  return showClient(client, initialPrice);
}

function showClient(client: ReturnType<typeof testClient>, initialPrice?: string, status?: ReactNode) {
  render(
    <DexProvider client={client} session={keycloakSession(TRADER)}>
      <PoolMarket poolId={POOL.poolId} initialPrice={initialPrice} status={status} />
    </DexProvider>,
  );
  return userEvent.setup();
}

function metric(label: string) {
  return screen.getByText(label, { selector: 'dt' }).nextElementSibling! as HTMLElement;
}

function expectUnavailable(element: HTMLElement) {
  const unavailable = within(element).getByTitle('Unavailable');
  expect(unavailable).toHaveAccessibleName('Unavailable');
  expect(within(unavailable).getByText('—')).toHaveAttribute('aria-hidden', 'true');
  expect(within(unavailable).getByText('Unavailable')).toHaveClass('sr-only');
}

function point(overrides: Partial<PoolMarketHistoryPoint> = {}): PoolMarketHistoryPoint {
  return {
    at: '2026-10-09T12:00:00Z',
    spotPrice: '61000',
    baseReserve: '5',
    quoteReserve: '305000',
    lpTokenSupply: '1200',
    feeBps: '30',
    swapCount: 1,
    baseVolume: '1',
    quoteVolume: '0',
    baseFees: '0.003',
    quoteFees: '0',
    ...overrides,
  };
}

describe('pool market overview', () => {
  it('shows valued metrics without expanded data or valuation explanations', async () => {
    show(summary());
    expect(await screen.findByText('$600,000.00')).toBeInTheDocument();
    expect(metric('TVL')).toHaveTextContent('$600,000.00');
    expect(metric('24h volume')).toHaveTextContent('$60,000.00');
    expect(metric('24h fees')).toHaveTextContent('$180.00');
    expect(metric('Est. fee APR')).toHaveTextContent('10.95%');
    expect(screen.queryByRole('button', { name: 'Valuation details' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Price history data' })).not.toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByText(/USD figures use|prices updated|Price history will appear/)).not.toBeInTheDocument();
  });

  it('keeps token reserves visible when USD prices are missing', async () => {
    const value = summary();
    show(
      summary({
        pricing: {
          base: { status: 'MISSING', price: null },
          quote: { status: 'MISSING', price: null },
        },
        tvlUsd: null,
        aprEstimated: null,
        window24h: { ...value.window24h, feesUsd: null, volumeUsd: null },
      }),
    );
    await screen.findByText('BTC reserve', { selector: 'dt' });
    expect(metric('BTC reserve')).toHaveTextContent('5 BTC');
    expect(metric('USDC reserve')).toHaveTextContent('300,000 USDC');
    for (const label of ['TVL', '24h volume', '24h fees', 'Est. fee APR']) {
      expectUnavailable(metric(label));
    }
  });

  it('preserves a small current pool price in the compact overview', async () => {
    show(summary({ spotPrice: '0.0000000001' }));
    const price = await screen.findByTitle('0.0000000001');
    expect(price).toHaveTextContent('0.0000000001');
    expect(within(price).getByText('USDC / BTC')).toBeInTheDocument();
  });

  it.each([
    {
      name: 'positive values below the display precision',
      value: '0.0001',
      usd: '<$0.01',
      percent: '<0.01%',
    },
    { name: 'actual zero', value: '0', usd: '$0.00', percent: '0.00%' },
  ])('distinguishes $name in USD and APR metrics', async ({ value, usd, percent }) => {
    const initial = summary();
    show(
      summary({
        tvlUsd: value,
        aprEstimated: value,
        window24h: { ...initial.window24h, volumeUsd: value, feesUsd: value },
      }),
    );

    await screen.findByText('TVL', { selector: 'dt' });
    for (const label of ['TVL', '24h volume', '24h fees']) {
      expect(metric(label).textContent).toBe(usd);
    }
    expect(metric('Est. fee APR').textContent).toBe(percent);
  });

  it('shows missing values for expired prices and incomplete fee coverage', async () => {
    const value = summary();
    const expiredPrice = {
      ...value.pricing.base.price!,
      observedAt: '2026-10-09T23:58:00Z',
      expiresAt: '2026-10-09T23:59:00Z',
    };
    show(
      summary({
        pricing: {
          base: { status: 'STALE', price: expiredPrice },
          quote: value.pricing.quote,
        },
        tvlUsd: null,
        aprEstimated: null,
        window24h: {
          ...value.window24h,
          knownFeeSwapCount: 1,
          feesUsd: null,
          volumeUsd: null,
        },
      }),
    );
    await screen.findByText('BTC reserve', { selector: 'dt' });
    expectUnavailable(metric('TVL'));
    expectUnavailable(metric('24h fees'));
    expectUnavailable(metric('Est. fee APR'));
    expect(screen.queryByText(/valuation is unavailable|historical fee data is incomplete/)).not.toBeInTheDocument();
  });

  it('shows the missing APR while market history is being backfilled', async () => {
    const value = summary();
    show(
      summary({
        coverage: { ...value.coverage, backfillPending: true },
        aprEstimated: null,
      }),
    );
    await screen.findByText('$600,000.00');
    expectUnavailable(metric('Est. fee APR'));
    expect(screen.queryByText('Historical market data is still being updated.')).not.toBeInTheDocument();
  });

  it('shows no demo badge when test prices supply the valuation', async () => {
    const value = summary();
    show(
      summary({
        pricing: {
          base: {
            ...value.pricing.base,
            price: {
              ...value.pricing.base.price!,
              source: 'development-fixture',
            },
          },
          quote: {
            ...value.pricing.quote,
            price: {
              ...value.pricing.quote.price!,
              source: 'development-fixture',
            },
          },
        },
      }),
    );
    await screen.findByText('$600,000.00');
    expect(screen.queryByText('Demo valuation')).not.toBeInTheDocument();
    expect(screen.queryByText(/fixed test-token prices|Fixed demo price/)).not.toBeInTheDocument();
  });

  it('distinguishes the configured initial price from an empty pool market price', async () => {
    show(summary({ spotPrice: null, aprEstimated: null, tvlUsd: '0' }), [], '60000');
    await screen.findByText('Initial price');
    const price = screen.getByTitle('60000');
    expect(price).toHaveTextContent('60,000');
    expect(within(price).getByText('USDC / BTC')).toBeInTheDocument();
    expect(metric('TVL')).toHaveTextContent('$0.00');
    expectUnavailable(metric('Est. fee APR'));
    expect(screen.queryByText(/Initial price set by the DVV|Fee APR will be available/)).not.toBeInTheDocument();
  });

  it('keeps the current price missing when there is no reserve price or configured initial price', async () => {
    show(summary({ spotPrice: null }));
    const label = await screen.findByText('Current price');
    const price = label.nextElementSibling as HTMLElement;
    expectUnavailable(price);
    expect(within(price).queryByText('USDC / BTC')).not.toBeInTheDocument();
    expect(screen.queryByText('Initial price')).not.toBeInTheDocument();
    expect(screen.queryByTitle('60000')).not.toBeInTheDocument();
  });

  it('keeps known token volume visible when the other token price is missing', async () => {
    const value = summary();
    show(
      summary({
        pricing: {
          ...value.pricing,
          quote: { status: 'MISSING', price: null },
        },
        tvlUsd: null,
        aprEstimated: null,
      }),
    );
    await screen.findByText('TVL', { selector: 'dt' });
    expectUnavailable(metric('TVL'));
    expectUnavailable(metric('Est. fee APR'));
    expect(metric('24h volume')).toHaveTextContent('$60,000.00');
    expect(metric('24h fees')).toHaveTextContent('$180.00');
  });

  it.each([
    { name: 'no observations', items: [] },
    {
      name: 'an observation without a reserve price',
      items: [point({ spotPrice: null })],
    },
  ] as const)('shows an empty chart for $name', async ({ items }) => {
    show(summary(), items);
    expect(await screen.findByText('No price history')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /USDC per BTC, from/ })).not.toBeInTheDocument();
    expect(metric('TVL')).toHaveTextContent('$600,000.00');
    expect(screen.queryByText(/NaN|Infinity/)).not.toBeInTheDocument();
  });

  it('draws newest-first history in chronological order without a data table', async () => {
    const latest = point();
    const earlier = point({ at: '2026-10-09T11:00:00Z', spotPrice: '59000' });
    show(summary(), [latest, earlier]);
    const chart = await screen.findByRole('img', {
      name: /USDC per BTC, from/,
    });
    expect(chart).toHaveAttribute('preserveAspectRatio', 'none');
    const scale = chart.previousElementSibling!;
    expect(scale.children).toHaveLength(2);
    expect(scale.children[0]).toHaveTextContent('61,000');
    expect(scale.children[1]).toHaveTextContent('59,000');
    expect(chart).toHaveAccessibleName(
      `USDC per BTC, from ${formatDateTime(earlier.at)} to ${formatDateTime(latest.at)}`,
    );
    expect(chart).toHaveAccessibleDescription(/First 59,000, last 61,000, low 59,000, high 61,000\s*\./);
    const points = chart
      .querySelector('polyline')!
      .getAttribute('points')!
      .split(' ')
      .map((value) => value.split(',').map(Number));
    expect(points).toHaveLength(2);
    expect(points[0]![0]).toBeLessThan(points[1]![0]!);
    expect(points[0]![1]).toBeGreaterThan(points[1]![1]!);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Price history data' })).not.toBeInTheDocument();
  });

  it('keeps close chart bounds distinct and describes their exact prices', async () => {
    const earlier = point({
      at: '2026-10-09T11:00:00Z',
      spotPrice: '60000.001',
    });
    const later = point({ spotPrice: '60000.004' });
    show(summary(), [later, earlier]);

    const chart = await screen.findByRole('img', {
      name: /USDC per BTC, from/,
    });
    const scale = chart.previousElementSibling!;
    expect(scale).toHaveAttribute('data-flat', 'false');
    expect(scale.children).toHaveLength(2);
    expect(scale.children[0]).toHaveTextContent(/^60,000\.004$/);
    expect(scale.children[1]).toHaveTextContent(/^60,000\.001$/);
    expect(scale.children[0]).toHaveAttribute('title', '60000.004');
    expect(scale.children[1]).toHaveAttribute('title', '60000.001');
    expect(chart).toHaveAccessibleDescription(
      /First 60,000\.001, last 60,000\.004, low 60,000\.001, high 60,000\.004\s*\./,
    );
  });

  it('describes first, last, low and high prices without padded decimal zeros', async () => {
    show(summary(), [
      point({ at: '2026-10-09T14:00:00Z', spotPrice: '1205.1250000000' }),
      point({ at: '2026-10-09T13:00:00Z', spotPrice: '1210.2500000000' }),
      point({ at: '2026-10-09T12:00:00Z', spotPrice: '1190.0000000000' }),
      point({ at: '2026-10-09T11:00:00Z', spotPrice: '1200.5000000000' }),
    ]);

    const chart = await screen.findByRole('img', {
      name: /USDC per BTC, from/,
    });
    expect(chart).toHaveAccessibleDescription(/First 1,200\.5, last 1,205\.125, low 1,190, high 1,210\.25\s*\./);
    expect(chart.querySelector('desc')).not.toHaveTextContent(/\.\d{10}/);
  });

  it('shows a centered scale label and a round marker for a single price observation', async () => {
    const single = point({
      spotPrice: '0.0000000001',
      quoteReserve: '0.0000000005',
    });
    show(summary(), [single]);
    const chart = await screen.findByRole('img', {
      name: /USDC per BTC, from/,
    });
    expect(chart).toHaveAccessibleDescription(
      /First 0\.0000000001, last 0\.0000000001, low 0\.0000000001, high 0\.0000000001\s*\./,
    );
    const scale = chart.previousElementSibling!;
    expect(scale).toHaveAttribute('data-flat', 'true');
    expect(scale.children).toHaveLength(1);
    expect(scale).toHaveTextContent('0.0000000001');
    const marker = chart.querySelector('line');
    expect(marker).toHaveAttribute('x1', '320');
    expect(marker).toHaveAttribute('x2', '320');
    expect(marker).toHaveAttribute('y1', '100');
    expect(marker).toHaveAttribute('y2', '100');
    expect(marker).toHaveAttribute('stroke-width', '10');
    expect(marker).toHaveAttribute('stroke-linecap', 'round');
    expect(marker).toHaveAttribute('vector-effect', 'non-scaling-stroke');
    expect(chart.querySelector('circle')).not.toBeInTheDocument();
  });

  it.each(['summary', 'history'] as const)(
    'retries an initial %s failure without showing partial data',
    async (failed) => {
      let rejectRead!: (cause: Error) => void;
      const firstRead = new Promise<never>((_, reject) => {
        rejectRead = reject;
      });
      const market = vi.fn().mockResolvedValue(summary());
      const marketHistory = vi.fn().mockResolvedValue({
        poolId: POOL.poolId,
        items: [point()],
        nextCursor: null,
      });
      if (failed === 'summary') market.mockReturnValueOnce(firstRead);
      else marketHistory.mockReturnValueOnce(firstRead);
      const user = showClient(
        testClient({ pools: { market, marketHistory } }),
        undefined,
        <PoolStatus pause={{ ...POOL_SUMMARY, paused: true, pausedAt: PAUSED_AT }} noun="deposits" />,
      );

      expect(await screen.findByText('Loading pool market data…')).toBeInTheDocument();
      const poolStatus = screen.getByText('Pool status').closest('[role="status"]')!;
      expect(poolStatus).toBeVisible();
      expect(poolStatus).toHaveTextContent('Paused since');
      await act(async () => rejectRead(new Error('Market endpoint could not be reached.')));
      expect(await screen.findByRole('alert')).toHaveTextContent('Market endpoint could not be reached.');
      expect(screen.queryByText('$600,000.00')).not.toBeInTheDocument();
      expect(poolStatus).toBeVisible();
      expect(poolStatus).toHaveTextContent('New deposits are on hold.');
      expect(screen.getAllByText('Pool status')).toHaveLength(1);

      await user.click(screen.getByRole('button', { name: 'Try again' }));

      expect(await screen.findByText('$600,000.00')).toBeInTheDocument();
      expect(await screen.findByRole('img', { name: /USDC per BTC, from/ })).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(poolStatus).toBeVisible();
      expect(screen.getAllByText('Pool status')).toHaveLength(1);
      expect(market).toHaveBeenCalledTimes(2);
      expect(marketHistory).toHaveBeenCalledTimes(2);
      expect(market).toHaveBeenCalledWith(POOL.poolId, {
        signal: expect.any(AbortSignal),
      });
      expect(marketHistory).toHaveBeenCalledWith(POOL.poolId, { limit: 100 }, { signal: expect.any(AbortSignal) });
    },
  );

  it('polls both endpoints, keeps the previous market data after a failed refresh, and recovers', async () => {
    vi.useFakeTimers();
    try {
      let current = summary();
      let items = [point()];
      let historyFailure = false;
      const market = vi.fn(async () => current);
      const marketHistory = vi.fn(async () => {
        if (historyFailure) throw new Error('History refresh failed.');
        return { poolId: POOL.poolId, items, nextCursor: null };
      });
      showClient(testClient({ pools: { market, marketHistory } }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(metric('TVL')).toHaveTextContent('$600,000.00');

      current = summary({ tvlUsd: '620000' });
      items = [point({ at: '2026-10-09T13:00:00Z', spotPrice: '62000' }), point()];
      await act(async () => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));

      expect(market).toHaveBeenCalledTimes(2);
      expect(marketHistory).toHaveBeenCalledTimes(2);
      expect(metric('TVL')).toHaveTextContent('$620,000.00');
      expect(screen.getByRole('img', { name: /USDC per BTC, from/ })).toHaveAccessibleName(
        `USDC per BTC, from ${formatDateTime(point().at)} to ${formatDateTime(items[0]!.at)}`,
      );

      current = summary({ tvlUsd: '630000' });
      historyFailure = true;
      await act(async () => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));

      expect(screen.getByText('Could not refresh')).toBeInTheDocument();
      expect(screen.getByText('History refresh failed.')).toBeInTheDocument();
      expect(metric('TVL')).toHaveTextContent('$620,000.00');
      expect(screen.queryByText('$630,000.00')).not.toBeInTheDocument();
      expect(screen.getByRole('img', { name: /USDC per BTC, from/ })).toBeInTheDocument();

      historyFailure = false;
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));

      expect(metric('TVL')).toHaveTextContent('$630,000.00');
      expect(screen.queryByText('Could not refresh')).not.toBeInTheDocument();
      expect(market).toHaveBeenCalledTimes(4);
      expect(marketHistory).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
