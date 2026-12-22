import { DexClientError, type DepositRequest, type LiquidityRequestState, type PoolSummary } from '@canton-dex/client';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createClientForTest, createPoolForTest } from '../../test/client';
import { clickButton, createOnboardingIn, selectTab } from '../../test/onboarding';
import { getChartScaleTop } from './DailyRequestsChart';
import { findPoolValue, formatSummaryAmount } from './helpers';
import { VenuePools } from './VenuePools';

const pool: PoolSummary = {
  ...createPoolForTest('p1', 'dCBTC', '50000'),
  reserves: { baseReserve: '25', quoteReserve: '1250000', lpTokenSupply: '4000', lockedSupply: '1' },
};

const settled: LiquidityRequestState = {
  status: 'confirmed',
  result: {
    outcome: 'settled',
    baseAmount: '0.25',
    quoteAmount: '100.5',
    lpAmount: '3.25',
    settledAt: '2026-12-20T11:00:00Z',
  },
};

function createDeposit(
  requestId: string,
  createdAt: string,
  state: LiquidityRequestState = { status: 'pending' },
  poolId = pool.poolId,
): DepositRequest {
  return {
    requestId,
    poolId,
    traderAccountId: 'trader-1',
    partyId: 'trader::party',
    baseAmount: '0.25',
    quoteAmount: '100.5',
    createdAt,
    ...state,
  };
}

const createPage = <T,>(items: T[], nextCursor: string | null = null) => ({ items, nextCursor, pools: [] });

function createOperatorClient() {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([pool]);
  client.admin.listOnboardings.mockResolvedValue([]);
  return client;
}

async function openPool(client: ReturnType<typeof createClientForTest>) {
  render(<VenuePools client={client} role="OPERATOR" />);
  await clickButton(`View pool ${pool.name}`);
  return screen.findByRole('heading', { level: 1, name: pool.name });
}

describe('pool summary amounts', () => {
  it.each([
    ['1250000', '1,250,000'],
    ['12.5', '12.50'],
    ['0.001234567', '0.001235'],
    ['0.00000000001', '0.00000000001'],
    ['0.00000000001234567891', '0.00000000001235'],
  ])('shows %s as %s', (amount, shown) => {
    expect(formatSummaryAmount(amount)).toBe(shown);
  });

  it('values the pool at twice its quote reserve and keeps a tiny LP token value above zero', () => {
    expect(findPoolValue(pool.reserves)).toEqual({
      reserveValue: '1250000',
      totalValue: '2500000',
      lpTokenValue: '625',
    });
    const tinyValue = `0.${'0'.repeat(27)}2`;
    const tiny = findPoolValue({
      baseReserve: '1',
      quoteReserve: '0.0000000001',
      lpTokenSupply: '1000000000000000000',
      lockedSupply: '0',
    });
    expect(tiny?.lpTokenValue).toBe(tinyValue);
    expect(formatSummaryAmount(tinyValue)).toBe(tinyValue);
  });

  it.each([
    [0, 2],
    [3, 4],
    [7, 10],
    [11, 20],
    [120, 200],
  ])('puts the top of a chart scale for %i requests at %i', (largest, top) => {
    expect(getChartScaleTop(largest)).toBe(top);
  });
});

describe('operator pool page', () => {
  it('opens a pool from its card, shows its value and returns the focus to all pools', async () => {
    render(<VenuePools client={createOperatorClient()} role="OPERATOR" />);
    fireEvent.click(await screen.findByRole('group', { name: pool.name }));
    expect(document.activeElement).toBe(await screen.findByRole('heading', { level: 1, name: pool.name }));
    const overview = within(screen.getByRole('tabpanel', { name: 'Overview' }));
    expect(overview.getByText('2,500,000.00')).toBeDefined();
    expect(overview.getByText('50,000.00')).toBeDefined();
    expect(overview.getByText('625.00')).toBeDefined();
    expect(overview.getByText('3,999')).toBeDefined();
    await clickButton('All pools');
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: 'Pools' }));
  });

  it('shows All pools first, opens Pool proposals for a new pool and shows neither view on a pool page', async () => {
    const client = createOperatorClient();
    const { listPoolProposals, loadPoolProposalOptions } = client.admin;
    loadPoolProposalOptions.mockResolvedValue({
      operator: 'operator::venue',
      dvv: 'dvv::venue',
      factoryCid: 'factory',
      registryCid: 'registry',
      settlementDeadline: new Date(Date.now() + 900_000).toISOString(),
      reviewUntilMs: Date.now() + 795_000,
      tokens: [{ admin: 'dvv::venue', id: 'dCBTC', decimals: 6 }],
    });
    render(<VenuePools client={client} role="OPERATOR" />);
    await screen.findByRole('group', { name: pool.name });
    expect(screen.getAllByRole('tab').map(({ textContent }) => textContent)).toEqual(['All pools', 'Pool proposals']);
    expect(screen.getByRole('tab', { name: 'All pools' }).getAttribute('aria-selected')).toBe('true');
    expect(listPoolProposals).not.toHaveBeenCalled();

    await clickButton('New pool');
    expect(screen.getByRole('tab', { name: 'Pool proposals' }).getAttribute('aria-selected')).toBe('true');
    const baseAmount = await screen.findByLabelText<HTMLInputElement>('Base amount for seed');
    fireEvent.change(baseAmount, { target: { value: '0.5' } });
    expect(screen.queryByRole('button', { name: 'New pool' })).toBeNull();
    await screen.findByText('No pool proposals yet.');
    expect(listPoolProposals).toHaveBeenCalledOnce();

    await selectTab('All pools');
    fireEvent(document, new Event('visibilitychange'));
    fireEvent.click(screen.getByRole('group', { name: pool.name }));
    await screen.findByRole('heading', { level: 1, name: pool.name });
    expect(screen.queryByRole('tab', { name: /All pools|Pool proposals/ })).toBeNull();
    expect(listPoolProposals).toHaveBeenCalledOnce();

    await clickButton('All pools');
    await selectTab('Pool proposals');
    expect(screen.getByLabelText<HTMLInputElement>('Base amount for seed').value).toBe('0.5');
    await waitFor(() => {
      expect(listPoolProposals).toHaveBeenCalledTimes(2);
    });
  });

  it('shows every decimal place of each reserve, two of the value and spot price, and no token initials', async () => {
    const client = createOperatorClient();
    const bitcoinPool: PoolSummary = {
      ...createPoolForTest('p1', 'dCBTC', '98030.770848'),
      reserves: { baseReserve: '10.101237', quoteReserve: '990232.04886', lpTokenSupply: '3162', lockedSupply: '1' },
    };
    const goldPool: PoolSummary = {
      ...createPoolForTest('p2', 'deXAU', '4000.0638795'),
      reserves: {
        baseReserve: '250.023691',
        quoteReserve: '1000110.735143',
        lpTokenSupply: '15811',
        lockedSupply: '1',
      },
    };
    client.pools.listPools.mockResolvedValue([bitcoinPool, goldPool]);
    render(<VenuePools client={client} role="OPERATOR" />);
    const card = within(await screen.findByRole('group', { name: goldPool.name }));
    expect(card.getByText('1 deXAU = 4,000.06 cUSDC')).toBeDefined();
    expect(card.getAllByRole('term').map(({ textContent }) => textContent)).toEqual([
      'TVL',
      'deXAU reserve',
      'cUSDC reserve',
    ]);
    expect(card.getAllByRole('definition').map(({ textContent }) => textContent)).toEqual([
      '2,000,221.47 cUSDC',
      '250.023691 deXAU',
      '1,000,110.735143 cUSDC',
    ]);
    expect(['DC', 'DE', 'CU'].filter((initials) => screen.queryByText(initials) !== null)).toEqual([]);

    fireEvent.click(screen.getByRole('group', { name: bitcoinPool.name }));
    const overview = within(await screen.findByRole('tabpanel', { name: 'Overview' }));
    expect(overview.getByText('1,980,464.10')).toBeDefined();
    expect(overview.getByText('98,030.77')).toBeDefined();
    const reserves = within(overview.getByRole('heading', { name: 'Reserves' }).parentElement as HTMLElement);
    expect(reserves.getAllByRole('definition').map(({ textContent }) => textContent)).toEqual([
      '10.101237 dCBTC',
      '990,232.04886 cUSDC',
    ]);
    expect(['DC', 'CU'].filter((initials) => screen.queryByText(initials) !== null)).toEqual([]);
  });

  it('hides the approved traders after a refused read, also after a later failure of another kind', async () => {
    const client = createOperatorClient();
    client.admin.listOnboardings
      .mockResolvedValueOnce([createOnboardingIn('COMPLETED')])
      .mockRejectedValueOnce(new DexClientError('http', 'Forbidden', { status: 403 }))
      .mockRejectedValueOnce(new DexClientError('http', 'The venue is down', { status: 503 }));
    await openPool(client);
    await selectTab('Access');
    const table = within(await screen.findByRole('table', { name: 'Approved traders' }));
    expect(await table.findByText('Patagonia Markets')).toBeDefined();
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText(/Forbidden/);
    expect(screen.queryByText('Patagonia Markets')).toBeNull();
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText(/The venue is down/);
    expect(screen.queryByText('Patagonia Markets')).toBeNull();
  });

  it('reads the older page again while a request there can change, and only the newest page after that', async () => {
    const client = createOperatorClient();
    const newest = createDeposit('newest', '2026-12-20T10:00:00Z', settled);
    const older = createDeposit('older', '2026-12-10T10:00:00Z');
    const newestPage = createPage(
      [newest, createDeposit('other', '2026-12-20T09:00:00Z', settled, 'p1-other')],
      'older',
    );
    const list = client.depositRequests.listDepositRequests
      .mockResolvedValueOnce(newestPage)
      .mockResolvedValueOnce(createPage([older]))
      .mockResolvedValueOnce(newestPage)
      .mockResolvedValueOnce(createPage([{ ...older, ...settled }]))
      .mockResolvedValue(newestPage);
    client.withdrawalRequests.listWithdrawalRequests.mockResolvedValue(createPage([]));
    client.swaps.listSwapRequests.mockResolvedValue(createPage([]));
    await openPool(client);
    await selectTab('Activity');
    const table = within(await screen.findByRole('table', { name: 'Recent activity' }));
    expect(await table.findByText('Unconfirmed')).toBeDefined();
    expect(table.getAllByRole('row')).toHaveLength(3);
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => {
      expect(table.queryByText('Unconfirmed')).toBeNull();
    });
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => {
      expect(list).toHaveBeenCalledTimes(5);
    });
    expect(list.mock.calls.map(([query]) => [query?.search, query?.cursor])).toEqual([
      [pool.poolId, undefined],
      [pool.poolId, 'older'],
      [pool.poolId, undefined],
      [pool.poolId, 'older'],
      [pool.poolId, undefined],
    ]);
  });
});
