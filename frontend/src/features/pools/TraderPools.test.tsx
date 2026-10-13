import { BACKGROUND_POLL_MS } from '../../app/polling';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PoolMarketPreview } from '@canton-dex/client';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { DexProvider } from '../../app/runtime';
import type { PoolAccessStatus, PoolDetail, PoolSummary } from '../../lib/api/types';
import { keycloakSession, testClient } from '../../test/clients';
import { testWallet } from '../../test/wallets';
import { BTC, onboarded, POOL, POOL_ID, POOL_SUMMARY, TRADER, USDC } from '../../test/venue-fixtures';
import { TraderPools } from './TraderPools';
import { TraderPoolPage } from './TraderPoolPage';

async function poolPage() {
  const title = await screen.findByRole('heading', { name: POOL.name, level: 1 });
  return title.closest<HTMLElement>('.trader-pool-page')!;
}

function showPools({
  pools = [POOL_SUMMARY],
  listPools = () => Promise.resolve(pools),
  access = [{ poolId: POOL_ID, hasAccess: true, request: null }],
  getAccess = () => Promise.resolve(access),
  getPool = () => Promise.resolve(POOL),
  getMarketPreview,
  market = true,
  initialPoolId,
}: {
  pools?: PoolSummary[];
  listPools?: () => Promise<PoolSummary[]>;
  access?: PoolAccessStatus[];
  getAccess?: () => Promise<PoolAccessStatus[]>;
  getPool?: () => Promise<PoolDetail>;
  getMarketPreview?: () => Promise<PoolMarketPreview>;
  market?: boolean;
  initialPoolId?: string;
} = {}) {
  const onSwap = vi.fn();
  const onLiquidity = vi.fn();
  const onOpenPool = vi.fn();
  const renderPoolMarket = vi.fn((poolId: string, initialPrice?: string) => (
    <p data-initial-price={initialPrice}>Market for {poolId}</p>
  ));
  const client = testClient({
    pools: {
      list: listPools,
      get: getPool,
      access: getAccess,
      ...(getMarketPreview ? { marketPreview: getMarketPreview } : {}),
    },
    onboarding: { mine: () => Promise.resolve(onboarded()) },
  });
  function Catalogue() {
    const [selected, setSelected] = useState(initialPoolId);
    return selected ? (
      <TraderPoolPage
        poolId={selected}
        onBack={() => setSelected(undefined)}
        onSwap={onSwap}
        onLiquidity={onLiquidity}
        onGoToOnboarding={() => {}}
        renderPoolMarket={market ? renderPoolMarket : undefined}
      />
    ) : (
      <TraderPools
        onGoToOnboarding={() => {}}
        onOpenPool={(poolId, filters) => {
          onOpenPool(poolId, filters);
          setSelected(poolId);
        }}
      />
    );
  }
  render(
    <DexProvider client={client} session={keycloakSession(TRADER)} wallet={testWallet()}>
      <Catalogue />
    </DexProvider>,
  );
  return { user: userEvent.setup(), onSwap, onLiquidity, onOpenPool, renderPoolMarket };
}

describe('pool catalogue actions', () => {
  it.each(['catalogue', 'details'] as const)(
    'focuses the pool name when %s resolves and preserves focus when the other read completes',
    async (firstRead) => {
      let resolveCatalogue!: (pools: PoolSummary[]) => void;
      let resolveDetails!: (pool: PoolDetail) => void;
      const catalogue = new Promise<PoolSummary[]>((resolve) => {
        resolveCatalogue = resolve;
      });
      const details = new Promise<PoolDetail>((resolve) => {
        resolveDetails = resolve;
      });
      showPools({ initialPoolId: POOL_ID, listPools: () => catalogue, getPool: () => details });
      expect(screen.getByRole('heading', { name: 'Pool', level: 1 })).not.toHaveFocus();

      await act(async () => {
        if (firstRead === 'catalogue') resolveCatalogue([POOL_SUMMARY]);
        else resolveDetails(POOL);
      });
      expect(screen.getByRole('heading', { name: POOL.name, level: 1 })).toHaveFocus();
      const back = screen.getByRole('button', { name: 'Pools' });
      await act(async () => back.focus());
      await act(async () => {
        if (firstRead === 'catalogue') resolveDetails(POOL);
        else resolveCatalogue([POOL_SUMMARY]);
      });
      expect(back).toHaveFocus();
    },
  );

  it('preserves a control chosen during loading when the pool name arrives', async () => {
    let resolveCatalogue!: (pools: PoolSummary[]) => void;
    const catalogue = new Promise<PoolSummary[]>((resolve) => {
      resolveCatalogue = resolve;
    });
    const { user } = showPools({
      initialPoolId: POOL_ID,
      listPools: () => catalogue,
      getPool: () => new Promise(() => {}),
    });
    await user.tab();
    const back = screen.getByRole('button', { name: 'Pools' });
    expect(back).toHaveFocus();
    await act(async () => resolveCatalogue([POOL_SUMMARY]));
    expect(screen.getByRole('heading', { name: POOL.name, level: 1 })).toBeInTheDocument();
    expect(back).toHaveFocus();
  });

  it('offers one retry after an initial access failure and enables actions only after a confirmed grant', async () => {
    const getAccess = vi
      .fn()
      .mockRejectedValueOnce(new Error('Pool access unavailable'))
      .mockResolvedValue([{ poolId: POOL_ID, hasAccess: true, request: null }]);
    const { user, onSwap, onLiquidity } = showPools({ initialPoolId: POOL_ID, getAccess });
    const details = await poolPage();
    const access = within(details).getByRole('complementary', { name: 'Pool access' });
    await within(access).findByText('Pool access unavailable');
    expect(within(access).getAllByText('Pool access unavailable')).toHaveLength(1);
    expect(within(access).getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
    expect(within(access).queryByText('Access unavailable')).not.toBeInTheDocument();
    expect(within(access).queryByText('Checking pool access…')).not.toBeInTheDocument();
    expect(within(access).queryByText('Pool access could not be checked.')).not.toBeInTheDocument();
    expect(within(access).queryByRole('button', { name: 'Trade' })).not.toBeInTheDocument();
    expect(within(access).queryByRole('button', { name: 'Create position' })).not.toBeInTheDocument();
    expect(within(access).queryByRole('button', { name: 'Request access' })).not.toBeInTheDocument();
    expect(onSwap).not.toHaveBeenCalled();
    expect(onLiquidity).not.toHaveBeenCalled();

    await user.click(within(access).getByRole('button', { name: 'Try again' }));
    await within(access).findByText('Access approved');
    expect(getAccess).toHaveBeenCalledTimes(2);
    expect(within(access).queryByText('Pool access unavailable')).not.toBeInTheDocument();
    const trade = within(access).getByRole('button', { name: 'Trade' });
    const position = within(access).getByRole('button', { name: 'Create position' });
    expect(trade).toBeEnabled();
    expect(position).toBeEnabled();
    await user.click(trade);
    await user.click(position);
    expect(onSwap).toHaveBeenCalledExactlyOnceWith(POOL_ID);
    expect(onLiquidity).toHaveBeenCalledExactlyOnceWith(POOL_ID);
  });

  it('returns to the catalogue when a restored pool is no longer available', async () => {
    const { user } = showPools({
      initialPoolId: 'removed-pool',
      pools: [],
      getPool: () => new Promise(() => {}),
    });
    await screen.findByText('Pool no longer available');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Trade' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Pools' }));
    expect(await screen.findByRole('heading', { name: 'Pools', level: 1 })).toBeInTheDocument();
    expect(await screen.findByText('No pools yet')).toBeInTheDocument();
  });

  it('opens a pool overview before trading or creating a position with the approved pool selected', async () => {
    const { user, onSwap, onLiquidity } = showPools();
    const view = await screen.findByRole('button', { name: `View pool ${POOL.name}` });
    expect(screen.queryByRole('button', { name: /Trade/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Create position/ })).not.toBeInTheDocument();
    await user.click(view);
    const details = await poolPage();
    await user.click(within(details).getByRole('button', { name: 'Trade' }));
    expect(onSwap).toHaveBeenCalledWith(POOL_ID);
    await user.click(within(details).getByRole('button', { name: 'Create position' }));
    expect(onLiquidity).toHaveBeenCalledWith(POOL_ID);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create pool' })).not.toBeInTheDocument();
  });

  it('uses the singular count for one pool', async () => {
    showPools();
    expect(await screen.findByText('1 pool')).toBeInTheDocument();
    expect(screen.queryByText('1 pools')).not.toBeInTheDocument();
  });

  it.each([true, false])('keeps the market preview visible with approved access=%s', async (hasAccess) => {
    showPools({ access: [{ poolId: POOL_ID, hasAccess, request: null }] });
    await screen.findByRole('button', { name: `View pool ${POOL.name}` });
    expect(screen.getByText('Fee', { selector: 'dt' })).toBeInTheDocument();
    expect(screen.getByText('TVL', { selector: 'dt' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Trade/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Create position/ })).not.toBeInTheDocument();
  });

  it('uses the saved instruments for marks even when the pool name does not describe its pair', async () => {
    const getPool = vi.fn(() => Promise.resolve(POOL));
    const getMarketPreview = vi.fn(() =>
      Promise.resolve({
        poolId: POOL_ID,
        baseInstrument: BTC,
        quoteInstrument: USDC,
        feeBps: '30',
        tvlUsd: '600000',
        asOf: '2026-10-10T12:00:00Z',
      }),
    );
    showPools({ pools: [{ ...POOL_SUMMARY, name: 'Main market' }], getPool, getMarketPreview });
    await screen.findByText('$600,000.00');
    expect(screen.getByRole('heading', { name: 'Main market', level: 2 })).toBeInTheDocument();
    expect(screen.getByText('BT')).toBeInTheDocument();
    expect(screen.getByText('US')).toBeInTheDocument();
    expect(screen.queryByText('MA')).not.toBeInTheDocument();
    expect(getMarketPreview).toHaveBeenCalledTimes(1);
    expect(getPool).not.toHaveBeenCalled();
  });

  it('keeps unknown token marks neutral while the market read is loading and after an initial failure', async () => {
    let rejectPreview!: (error: Error) => void;
    const preview = new Promise<PoolMarketPreview>((_, reject) => {
      rejectPreview = reject;
    });
    showPools({ pools: [{ ...POOL_SUMMARY, name: 'Main market' }], getMarketPreview: () => preview });
    await screen.findByRole('button', { name: 'View pool Main market' });
    expect(screen.queryByText('MA')).not.toBeInTheDocument();
    expect(screen.queryByText('BT')).not.toBeInTheDocument();
    expect(screen.queryByText('US')).not.toBeInTheDocument();
    await act(async () => rejectPreview(new Error('Market data unavailable')));
    await screen.findByRole('button', { name: 'Refresh market data' });
    expect(screen.getByRole('heading', { name: 'Main market', level: 2 })).toBeInTheDocument();
    expect(screen.queryByText('MA')).not.toBeInTheDocument();
    expect(screen.queryByText('BT')).not.toBeInTheDocument();
    expect(screen.queryByText('US')).not.toBeInTheDocument();
  });

  it('keeps trading and position creation disabled on a paused pool while details remain available', async () => {
    let paused = true;
    const { user, onSwap, onLiquidity } = showPools({
      pools: [{ ...POOL_SUMMARY, paused: true }],
      getPool: async () => ({ ...POOL, paused }),
    });
    await user.click(await screen.findByRole('button', { name: `View pool ${POOL.name}` }));
    const details = await poolPage();
    const trade = within(details).getByRole('button', { name: 'Trade' });
    const position = within(details).getByRole('button', { name: 'Create position' });
    expect(trade).toBeDisabled();
    expect(position).toBeDisabled();
    await user.click(trade);
    await user.click(position);
    expect(onSwap).not.toHaveBeenCalled();
    expect(onLiquidity).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(within(details).getByRole('button', { name: 'Trade' })).toBeDisabled();
    expect(within(details).getByRole('button', { name: 'Create position' })).toBeDisabled();
    paused = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(trade).toBeEnabled());
    expect(position).toBeEnabled();
    paused = true;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(trade).toBeDisabled());
  });

  it('requires pool access before offering direct trading or position creation', async () => {
    const { user } = showPools({
      access: [{ poolId: POOL_ID, hasAccess: false, request: null }],
    });
    const request = await screen.findByRole('button', {
      name: `Request access to ${POOL.name}`,
    });
    await waitFor(() => expect(request).toBeEnabled());
    expect(screen.queryByRole('button', { name: `Trade ${POOL.name}` })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: `Create position in ${POOL.name}` })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: `View pool ${POOL.name}` }));
    const details = await poolPage();
    const access = within(details).getByRole('complementary', { name: 'Pool access' });
    expect(within(access).getByText('Access required')).toBeInTheDocument();
    expect(within(access).queryByRole('button', { name: 'Trade' })).not.toBeInTheDocument();
    expect(within(access).queryByRole('button', { name: 'Create position' })).not.toBeInTheDocument();
  });

  it.each([false, true])(
    'blocks trading in an empty catalogue pool and respects paused=%s for deposits',
    async (paused) => {
      const { user, onSwap, onLiquidity } = showPools({
        pools: [{ ...POOL_SUMMARY, hasLiquidity: false, paused }],
        getPool: () => new Promise(() => {}),
      });
      await user.click(await screen.findByRole('button', { name: `View pool ${POOL.name}` }));
      const details = await poolPage();
      const trade = within(details).getByRole('button', { name: 'Trade' });
      expect(trade).toBeDisabled();
      expect(trade).toHaveAccessibleDescription('This pool needs liquidity before trading.');
      await user.click(trade);
      expect(onSwap).not.toHaveBeenCalled();
      const createPosition = within(details).getByRole('button', { name: 'Create position' });
      if (paused) expect(createPosition).toBeDisabled();
      else expect(createPosition).toBeEnabled();
      await user.click(createPosition);
      if (paused) expect(onLiquidity).not.toHaveBeenCalled();
      else expect(onLiquidity).toHaveBeenCalledWith(POOL_ID);

      expect(within(details).getByRole('button', { name: 'Trade' })).toBeDisabled();
      expect(within(details).getByText('This pool needs liquidity before trading.')).toBeInTheDocument();
      if (paused) expect(within(details).getByRole('button', { name: 'Create position' })).toBeDisabled();
      else expect(within(details).getByRole('button', { name: 'Create position' })).toBeEnabled();
    },
  );

  it.each([undefined, null])('does not infer empty status from catalogue hasLiquidity=%s', async (hasLiquidity) => {
    const getPool = vi.fn(() => new Promise<PoolDetail>(() => {}));
    const { user, onSwap } = showPools({ pools: [{ ...POOL_SUMMARY, hasLiquidity }], getPool });
    const view = await screen.findByRole('button', { name: `View pool ${POOL.name}` });
    expect(getPool).not.toHaveBeenCalled();
    await user.click(view);
    const details = await poolPage();
    const trade = within(details).getByRole('button', { name: 'Trade' });
    expect(trade).toBeEnabled();
    await user.click(trade);
    expect(onSwap).toHaveBeenCalledWith(POOL_ID);
    expect(within(details).getByRole('button', { name: 'Trade' })).toBeEnabled();
    expect(within(details).queryByText('This pool needs liquidity before trading.')).not.toBeInTheDocument();
  });

  it.each([true, false])('blocks trading when loaded LP supply is exactly zero, with market=%s', async (market) => {
    const { user, onSwap, onLiquidity } = showPools({
      market,
      getPool: () =>
        Promise.resolve({
          ...POOL,
          settings: { ...POOL.settings, baseReserve: '0', quoteReserve: '0', lpTokenSupply: '0.0000000000' },
        }),
    });
    await user.click(await screen.findByRole('button', { name: `View pool ${POOL.name}` }));
    const details = await poolPage();
    await within(details).findByText('This pool needs liquidity before trading.');
    const trade = within(details).getByRole('button', { name: 'Trade' });
    expect(trade).toBeDisabled();
    expect(trade).toHaveAccessibleDescription('This pool needs liquidity before trading.');
    await user.click(trade);
    expect(onSwap).not.toHaveBeenCalled();
    const createPosition = within(details).getByRole('button', { name: 'Create position' });
    expect(createPosition).toBeEnabled();
    await user.click(createPosition);
    expect(onLiquidity).toHaveBeenCalledWith(POOL_ID);
  });

  it('uses funded details instead of a stale empty catalogue, including a tiny positive LP supply', async () => {
    const { user, onSwap, renderPoolMarket } = showPools({
      pools: [{ ...POOL_SUMMARY, hasLiquidity: false }],
      getPool: () => Promise.resolve({ ...POOL, settings: { ...POOL.settings, lpTokenSupply: '0.0000000001' } }),
    });
    await user.click(await screen.findByRole('button', { name: `View pool ${POOL.name}` }));
    const details = await poolPage();
    await waitFor(() => expect(renderPoolMarket).toHaveBeenCalledWith(POOL_ID, POOL.settings.initialRatio));
    const trade = within(details).getByRole('button', { name: 'Trade' });
    expect(trade).toBeEnabled();
    expect(within(details).queryByText('This pool needs liquidity before trading.')).not.toBeInTheDocument();
    await user.click(trade);
    expect(onSwap).toHaveBeenCalledWith(POOL_ID);
  });

  it('does not infer an empty pool when its details cannot be loaded', async () => {
    const { user } = showPools({ getPool: () => Promise.reject(new Error('Pool details unavailable')) });
    await user.click(await screen.findByRole('button', { name: `View pool ${POOL.name}` }));
    const details = await poolPage();
    await within(details).findByText('Pool details unavailable');
    expect(within(details).getByRole('button', { name: 'Trade' })).toBeEnabled();
    expect(within(details).getByRole('button', { name: 'Create position' })).toBeEnabled();
    expect(within(details).queryByText('This pool needs liquidity before trading.')).not.toBeInTheDocument();
  });

  it.each([
    { cachedSupply: '0', initiallyFunded: false, freshlyFunded: true },
    { cachedSupply: '1200', initiallyFunded: true, freshlyFunded: false },
  ])(
    'uses the refreshed catalogue after details fail with cached LP supply $cachedSupply',
    async ({ cachedSupply, initiallyFunded, freshlyFunded }) => {
      vi.useFakeTimers();
      try {
        const listPools = vi.fn().mockResolvedValue([{ ...POOL_SUMMARY, hasLiquidity: initiallyFunded }]);
        const getPool = vi
          .fn()
          .mockResolvedValueOnce({ ...POOL, settings: { ...POOL.settings, lpTokenSupply: cachedSupply } })
          .mockRejectedValue(new Error('Pool details refresh failed'));
        const { onSwap, onLiquidity } = showPools({ listPools, getPool });
        await act(async () => {});
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: `View pool ${POOL.name}` }));
        });
        const details = screen
          .getByRole('heading', { name: POOL.name, level: 1 })
          .closest<HTMLElement>('.trader-pool-page')!;
        const access = within(details).getByRole('complementary', { name: 'Pool access' });
        const trade = within(access).getByRole('button', { name: 'Trade' });
        expect(getPool).toHaveBeenCalledTimes(1);
        if (initiallyFunded) expect(trade).toBeEnabled();
        else expect(trade).toBeDisabled();

        listPools.mockResolvedValue([{ ...POOL_SUMMARY, hasLiquidity: freshlyFunded }]);
        await act(async () => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));

        expect(getPool).toHaveBeenCalledTimes(2);
        expect(listPools).toHaveBeenCalledTimes(3);
        expect(within(details).getByText('Pool details refresh failed')).toBeInTheDocument();
        if (freshlyFunded) {
          expect(trade).toBeEnabled();
          expect(within(access).queryByText('This pool needs liquidity before trading.')).not.toBeInTheDocument();
        } else {
          expect(trade).toBeDisabled();
          expect(trade).toHaveAccessibleDescription('This pool needs liquidity before trading.');
        }
        fireEvent.click(trade);
        if (freshlyFunded) expect(onSwap).toHaveBeenCalledExactlyOnceWith(POOL_ID);
        else expect(onSwap).not.toHaveBeenCalled();
        const position = within(access).getByRole('button', { name: 'Create position' });
        expect(position).toBeEnabled();
        fireEvent.click(position);
        expect(onLiquidity).toHaveBeenCalledExactlyOnceWith(POOL_ID);
        expect(within(details).getByText(`Market for ${POOL_ID}`)).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('keeps the selected pool in detail actions and the supplied market view', async () => {
    const { user, onLiquidity, onOpenPool, renderPoolMarket } = showPools();
    await user.click(await screen.findByRole('button', { name: `View pool ${POOL.name}` }));
    const details = await poolPage();
    expect(onOpenPool).toHaveBeenCalledExactlyOnceWith(POOL_ID, { search: '', yours: false });
    expect(within(details).getByText(`Market for ${POOL_ID}`)).toBeInTheDocument();
    await waitFor(() => expect(renderPoolMarket).toHaveBeenCalledWith(POOL_ID, POOL.settings.initialRatio));
    const access = within(details).getByRole('complementary', { name: 'Pool access' });
    const createPosition = within(access).getByRole('button', { name: 'Create position' });
    expect(within(access).getByText('Access approved')).toBeInTheDocument();
    expect(within(access).getByRole('button', { name: 'Trade' })).toBeEnabled();
    expect(within(access).queryByText(`Market for ${POOL_ID}`)).not.toBeInTheDocument();
    expect(within(details).queryByText('BTC reserve')).not.toBeInTheDocument();
    expect(within(details).queryByText('USDC reserve')).not.toBeInTheDocument();
    expect(within(details).queryByText('Pool fee')).not.toBeInTheDocument();
    expect(within(details).queryByText('LP supply')).not.toBeInTheDocument();
    expect(within(details).getByRole('button', { name: 'Pool contracts and configuration' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await user.click(createPosition);
    expect(onLiquidity).toHaveBeenCalledWith(POOL_ID);
    expect(within(details).getByRole('button', { name: 'Trade' })).toBeInTheDocument();
  });

  it('keeps the market and pool actions available while details load, then supplies the initial price', async () => {
    let resolvePool!: (pool: PoolDetail) => void;
    const pendingPool = new Promise<PoolDetail>((resolve) => {
      resolvePool = resolve;
    });
    const { user, renderPoolMarket } = showPools({ getPool: () => pendingPool });
    await user.click(await screen.findByRole('button', { name: `View pool ${POOL.name}` }));
    const details = await poolPage();
    const access = within(details).getByRole('complementary', { name: 'Pool access' });
    expect(within(details).getByText(`Market for ${POOL_ID}`)).toBeInTheDocument();
    expect(renderPoolMarket).toHaveBeenCalledWith(POOL_ID, undefined);
    expect(within(access).getByRole('button', { name: 'Trade' })).toBeEnabled();
    expect(within(details).queryByText('This pool needs liquidity before trading.')).not.toBeInTheDocument();
    resolvePool(POOL);
    await waitFor(() => expect(renderPoolMarket).toHaveBeenCalledWith(POOL_ID, POOL.settings.initialRatio));
    expect(within(details).getByText(`Market for ${POOL_ID}`)).toBeInTheDocument();
    expect(within(access).getByRole('button', { name: 'Trade' })).toBeEnabled();
    await user.click(within(details).getByRole('button', { name: 'Pool contracts and configuration' }));
    expect(within(details).getByText(POOL.configId)).toBeInTheDocument();
    expect(within(details).getByText('60,000.00 USDC per BTC')).toBeInTheDocument();
  });

  it('shows reserves when no market view is supplied', async () => {
    const { user } = showPools({ market: false });
    await user.click(await screen.findByRole('button', { name: `View pool ${POOL.name}` }));
    const details = await poolPage();
    expect(await within(details).findByText('BTC reserve')).toBeInTheDocument();
    expect(within(details).getByText('USDC reserve')).toBeInTheDocument();
    expect(within(details).getByText('Pool fee')).toBeInTheDocument();
    expect(within(details).getByText('LP supply')).toBeInTheDocument();
    expect(within(details).getByRole('complementary', { name: 'Pool access' })).toBeInTheDocument();
  });
});
