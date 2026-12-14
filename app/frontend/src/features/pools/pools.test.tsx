import {
  DexClientError,
  type Position,
  type SwapSnapshot,
  type WithdrawalQuote,
  type WithdrawalQuoteInput,
} from '@canton-dex/client';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WalletConnectionProvider } from '../../app/walletConnection';
import { createClientForTest, createPoolForTest } from '../../test/client';
import {
  poolPausedLabel,
  poolPausedMessage,
  swapReservesConflictMessage,
  swapSnapshotLoadErrorMessage,
  deadlineRangeUnavailableMessage,
} from './helpers';
import { RequestResult } from './RequestResult';
import { TraderPools } from './TraderPools';

const grantedPool = createPoolForTest('btc-pool', 'dCBTC', '100000.1234567891');
const pools = [grantedPool, { ...createPoolForTest('gold-pool', 'deXAU'), hasPoolAccess: false }];
const position: Position = {
  poolId: 'btc-pool',
  lpAvailable: '7.5055534994',
  lpLocked: '0',
  share: '0.0415335463',
  redemption: { baseAmount: '4.333333', quoteAmount: '12.999999' },
};

function createSwapSnapshot(poolId: string, changes: Partial<SwapSnapshot> = {}): SwapSnapshot {
  const stateCid = changes.stateCid ?? `state-${poolId}`;
  return {
    poolId,
    stateCid,
    disclosedState: { templateId: 'pool-package:Pool:PoolState', contractId: stateCid, createdEventBlob: 'state-blob' },
    baseReserve: '100',
    quoteReserve: '300',
    baseDecimals: 8,
    quoteDecimals: 6,
    feeBps: 30,
    minDeadlineMs: 120_000,
    maxDeadlineMs: 86_400_000,
    reportedAtMs: Date.now(),
    ...changes,
  };
}

/** To override the default position or swap snapshot, set the mock after rendering and before opening the pool. */
function renderPools(client: ReturnType<typeof createClientForTest>) {
  client.positions.listPositions.mockResolvedValue([]);
  client.swaps.loadSwapSnapshot.mockImplementation((poolId) => Promise.resolve(createSwapSnapshot(poolId)));
  render(
    <WalletConnectionProvider identity="trader">
      <TraderPools client={client} />
    </WalletConnectionProvider>,
  );
}

it('lists every pool with the trader’s access to it and its spot price', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const bitcoinCard = within(await screen.findByRole('group', { name: 'dCBTC/cUSDC' }));
  const goldCard = within(screen.getByRole('group', { name: 'deXAU/cUSDC' }));
  expect(bitcoinCard.getByText('Access approved')).toBeDefined();
  expect(goldCard.getByText('Access required')).toBeDefined();
  expect(bitcoinCard.getByText('100000.1234567891 cUSDC per dCBTC')).toBeDefined();
  expect(goldCard.getByText('Spot price unavailable')).toBeDefined();
});

it.each([
  ['a granted pool', 'dCBTC', true],
  ['a pool without a grant', 'deXAU', false],
])('offers Review deposit only with access and a valid quote for %s', async (_case, baseSymbol, hasAccess) => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  vi.mocked(client.depositRequests.quoteDeposit, { partial: true }).mockResolvedValue({
    baseAmount: '0.25',
    quoteAmount: '100.5',
  });
  renderPools(client);
  const name = `${baseSymbol}/cUSDC`;
  fireEvent.click(await screen.findByRole('button', { name: `View pool ${name}` }));
  expect(screen.getByRole('heading', { level: 1, name: 'Set your position', description: name })).toBe(
    document.activeElement,
  );
  const deposit = screen.getByRole('form', { name: 'Amounts' });
  const baseAmount = within(deposit).getByRole<HTMLInputElement>('textbox', { name: `Deposit ${baseSymbol}` });
  const quoteAmount = within(deposit).getByRole<HTMLInputElement>('textbox', { name: 'Deposit cUSDC' });
  const submit = within(deposit).getByRole<HTMLButtonElement>('button', { name: 'Review deposit' });
  fireEvent.change(baseAmount, { target: { value: '25e-2' } });
  expect(quoteAmount.value).toBe('');
  expect(submit.disabled).toBe(true);
  expect(fireEvent.submit(deposit)).toBe(false);
  expect(client.depositRequests.prepareDeposit).not.toHaveBeenCalled();

  fireEvent.change(baseAmount, { target: { value: '0.25' } });
  if (hasAccess) await within(deposit).findByDisplayValue('100.5');
  else expect(client.depositRequests.quoteDeposit).not.toHaveBeenCalled();
  expect(submit.disabled).toBe(!hasAccess);
});

it('holds the deposit form of a paused pool and tells the trader why', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([{ ...grantedPool, paused: true }]);
  renderPools(client);
  const card = within(await screen.findByRole('group', { name: 'dCBTC/cUSDC' }));
  expect(card.getByText(poolPausedLabel)).toBeDefined();
  fireEvent.click(card.getByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const deposit = screen.getByRole('form', { name: 'Amounts' });
  fireEvent.change(within(deposit).getByRole('textbox', { name: 'Deposit dCBTC' }), { target: { value: '0.25' } });

  const submit = within(deposit).getByRole<HTMLButtonElement>('button', { name: 'Review deposit' });
  expect(submit.disabled).toBe(true);
  expect(submit.getAttribute('aria-describedby')).toBe(screen.getByText(poolPausedLabel).id);
  expect(client.depositRequests.quoteDeposit).not.toHaveBeenCalled();
});

it.each([
  ['queued', { outcome: 'queued' }],
  ['deferred', { outcome: 'deferred', cause: 'RatioOutOfBand', deferrals: 1, retryAt: '2026-12-11T10:00:10Z' }],
] as const)('tells the trader that a %s request of a paused pool waits for it to resume', (_label, result) => {
  render(<RequestResult kind="deposit" result={result} pool={{ ...grantedPool, paused: true }} />);
  expect(
    screen.getByText(`Deposit request submitted. ${poolPausedMessage} Your funds stay locked meanwhile.`),
  ).toBeDefined();
});

it('tells the trader that the funds of a request a paused pool did not settle return once it resumes', () => {
  const result = { outcome: 'not-settled', reason: 'Limit', cause: 'BelowMinLpOut', funds: 'returning' } as const;
  render(<RequestResult kind="deposit" result={result} pool={{ ...grantedPool, paused: true }} />);
  expect(screen.getByText(`${poolPausedMessage} Your funds return once it does.`)).toBeDefined();
});

it('refuses an amount with more decimal places than its token', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  vi.mocked(client.depositRequests.quoteDeposit, { partial: true }).mockResolvedValue({
    baseAmount: '0.25',
    quoteAmount: '100.123456',
  });
  renderPools(client);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const quoteAmount = screen.getByRole('textbox', { name: 'Deposit cUSDC' });
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Review deposit' });
  fireEvent.change(quoteAmount, { target: { value: '100.1234567' } });
  expect(screen.getByText('Enter a positive amount with at most 6 decimal places.')).toBeDefined();
  expect(submit.disabled).toBe(true);
  fireEvent.change(quoteAmount, { target: { value: '100.123456' } });
  await screen.findByDisplayValue('0.25');
  expect(client.depositRequests.quoteDeposit.mock.calls.map(([input]) => input)).toEqual([
    { poolId: grantedPool.poolId, side: 'quote', amount: '100.123456', slippageBps: 50 },
  ]);
  expect(submit.disabled).toBe(false);
});

it('does not prepare a deposit submitted for a pool without a grant', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool deXAU/cUSDC' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit deXAU' }), { target: { value: '1.5' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit cUSDC' }), { target: { value: '100.5' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Amounts' }));
  expect(client.depositRequests.quoteDeposit).not.toHaveBeenCalled();
  expect(client.depositRequests.prepareDeposit).not.toHaveBeenCalled();
});

it('opens the next pool with an empty form after a return to the catalogue', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit cUSDC' }), { target: { value: '100.5' } });
  fireEvent.click(screen.getByRole('button', { name: 'Change pool' }));
  fireEvent.click(screen.getByRole('button', { name: 'View pool deXAU/cUSDC' }));
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Deposit cUSDC' }).value).toBe('');
});

it.each(['initial load', 'refresh'])(
  'shows the empty catalogue only after a successful read when the %s fails',
  async (read) => {
    const client = createClientForTest();
    if (read === 'refresh') client.pools.listPools.mockResolvedValueOnce([]);
    client.pools.listPools.mockRejectedValueOnce(new Error('Catalogue unavailable')).mockResolvedValue([]);
    renderPools(client);
    if (read === 'refresh') {
      await screen.findByText('No pools available.');
      fireEvent(document, new Event('visibilitychange'));
    }
    await screen.findByText('Catalogue unavailable');
    expect(screen.queryByText('No pools available.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('No pools available.');
    expect(screen.queryByText('Catalogue unavailable')).toBeNull();
  },
);

it('reports a failed refresh on the open pool and replaces stale access on retry', async () => {
  const client = createClientForTest();
  client.pools.listPools
    .mockResolvedValueOnce([grantedPool])
    .mockRejectedValueOnce(new Error('Catalogue unavailable'))
    .mockResolvedValue([{ ...grantedPool, spotPrice: '200000.25', hasPoolAccess: false }]);
  renderPools(client);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const baseAmount = screen.getByRole<HTMLInputElement>('textbox', { name: 'Deposit dCBTC' });
  fireEvent.change(baseAmount, { target: { value: '1.25' } });
  expect(screen.getByText('Access approved')).toBeDefined();
  expect(screen.getByText('1 dCBTC = 100000.1234567891 cUSDC')).toBeDefined();

  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Catalogue unavailable');
  expect(screen.queryByText('Access approved')).toBeNull();
  expect(screen.getByText('Access unavailable')).toBeDefined();
  expect(screen.queryByText('1 dCBTC = 100000.1234567891 cUSDC')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('Access required');
  expect(screen.getByText('1 dCBTC = 200000.25 cUSDC')).toBeDefined();
  expect(baseAmount.value).toBe('1.25');
});

it.each([
  ['below the shown precision', '0.0000009999'],
  ['rounded down to zero', '0'],
])('shows a share %s as <0.0001%%, not 0%%', async (_case, share) => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([{ ...position, lpAvailable: '0.0000000001', share }]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const card = within(await screen.findByRole('group', { name: 'Your position' }));
  expect(await card.findByText('<0.0001%')).toBeDefined();
});

it('reads the trader’s positions only once a pool is open and shows the one of that pool', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([{ ...position, lpLocked: '2.5' }]);
  client.withdrawalRequests.quoteWithdrawal.mockImplementation((input) =>
    Promise.resolve(createWithdrawalQuote(input)),
  );
  await screen.findByRole('group', { name: 'dCBTC/cUSDC' });
  expect(client.positions.listPositions).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const card = within(await screen.findByRole('group', { name: 'Your position' }));
  expect(await card.findByText('7.5055534994 + 2.5 locked')).toBeDefined();
  expect(card.getByText('4.1533%')).toBeDefined();
  expect(card.getByText('4.333333 dCBTC + 12.999999 cUSDC')).toBeDefined();
  expect(client.positions.listPositions).toHaveBeenCalledOnce();

  const withdraw = within(screen.getByRole('form', { name: 'Withdraw' }));
  const lpAmount = withdraw.getByRole<HTMLInputElement>('textbox', { name: 'Redeem LP tokens' });
  fireEvent.click(withdraw.getByRole('button', { name: 'Max' }));
  expect(lpAmount.value).toBe('7.5055534994');
  await vi.waitFor(() => {
    expect(withdraw.getByRole<HTMLButtonElement>('button', { name: 'Review withdrawal' }).disabled).toBe(false);
  });
});

it.each([
  ['more LP than available', '7.5055534995'],
  ['eleven decimal places', '0.00000000001'],
  ['a negative amount', '-1'],
])('refuses to redeem %s', async (_case, amount) => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([position]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await screen.findByText('7.5055534994 LP available');
  const lpAmount = screen.getByRole<HTMLInputElement>('textbox', { name: 'Redeem LP tokens' });
  fireEvent.change(lpAmount, { target: { value: amount } });
  expect(lpAmount.getAttribute('aria-invalid')).toBe('true');
  fireEvent.change(lpAmount, { target: { value: '7.5055534994' } });
  expect(lpAmount.getAttribute('aria-invalid')).toBe('false');
});

it('shows an empty position without LP in the open pool and keeps Max disabled', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([position]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool deXAU/cUSDC' }));
  expect(await screen.findByText('No LP tokens in this pool.')).toBeDefined();
  expect(screen.getByText('0 LP available')).toBeDefined();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Max' }).disabled).toBe(true);
});

it('reports a failed position read and recovers on retry', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.positions.listPositions
    .mockRejectedValueOnce(new Error('Positions unavailable'))
    .mockResolvedValue([position]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await screen.findByText('Positions unavailable');
  expect(screen.queryByText('No LP tokens in this pool.')).toBeNull();
  const card = within(screen.getByRole('group', { name: 'Your position' }));
  fireEvent.click(card.getByRole('button', { name: 'Try again' }));
  expect(await card.findByText('7.5055534994')).toBeDefined();
  expect(card.queryByText('Positions unavailable')).toBeNull();
});

/** The venue's quote of 7.5055534994 LP: the payouts, and the minima the tolerance leaves. */
function createWithdrawalQuote(input: WithdrawalQuoteInput): WithdrawalQuote {
  const minima = input.toleranceBps === 100 ? ['4.289999', '12.869999'] : ['4.311666', '12.934999'];
  return {
    input,
    stateCid: 'state',
    baseAmount: '4.333333',
    quoteAmount: '12.999999',
    minBaseOut: minima[0] ?? '',
    minQuoteOut: minima[1] ?? '',
    baseDecimals: 6,
    quoteDecimals: 6,
    settlementDeadline: '2030-12-03T14:00:00Z',
  };
}

async function openWithdrawal(client: ReturnType<typeof createClientForTest>) {
  client.positions.listPositions.mockResolvedValue([position]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await screen.findByText('7.5055534994 LP available');
  fireEvent.click(screen.getByRole('button', { name: 'Max' }));
  return within(screen.getByRole('form', { name: 'Withdraw' }));
}

it('quotes the payouts and their minimum at the chosen tolerance, then reviews them before signing', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.withdrawalRequests.quoteWithdrawal.mockImplementation((input) =>
    Promise.resolve(createWithdrawalQuote(input)),
  );
  const withdraw = await openWithdrawal(client);
  const estimate = within(await withdraw.findByLabelText('Estimate'));
  expect(estimate.getByText('4.333333 dCBTC + 12.999999 cUSDC')).toBeDefined();
  expect(estimate.getByText('4.311666 dCBTC + 12.934999 cUSDC')).toBeDefined();

  fireEvent.click(withdraw.getByRole('button', { name: '1%' }));
  expect(withdraw.getByRole('button', { name: '1%' }).getAttribute('aria-pressed')).toBe('true');
  expect(await screen.findByText('4.289999 dCBTC + 12.869999 cUSDC')).toBeDefined();
  expect(client.withdrawalRequests.quoteWithdrawal.mock.lastCall?.[0]).toEqual({
    poolId: 'btc-pool',
    lpAmount: '7.5055534994',
    toleranceBps: 100,
  });

  fireEvent.click(screen.getByRole('button', { name: 'Review withdrawal' }));
  const review = within(await screen.findByRole('form', { name: 'Review withdrawal' }));
  expect(review.getByText('7.5055534994 LP')).toBeDefined();
  expect(review.getByText('1%')).toBeDefined();
  expect(client.withdrawalRequests.prepareWithdrawal).not.toHaveBeenCalled();
});

it('does not quote a withdrawal from a pool without a grant', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([{ ...position, poolId: 'gold-pool' }]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool deXAU/cUSDC' }));
  await screen.findByText('7.5055534994 LP available');
  fireEvent.click(screen.getByRole('button', { name: 'Max' }));
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Review withdrawal' });
  expect(submit.disabled).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Withdraw' }));
  expect(client.withdrawalRequests.quoteWithdrawal).not.toHaveBeenCalled();
});

it('keeps the amount and shows the error when the quote fails', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.withdrawalRequests.quoteWithdrawal.mockRejectedValue(new Error('Venue unavailable'));
  await openWithdrawal(client);
  expect(await screen.findByText('Venue unavailable')).toBeDefined();
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Redeem LP tokens' }).value).toBe('7.5055534994');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review withdrawal' }).disabled).toBe(true);
});

it('hides the position and the available LP after a failed refresh until a read succeeds', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.positions.listPositions
    .mockResolvedValueOnce([position])
    .mockRejectedValueOnce(new Error('Positions unavailable'))
    .mockResolvedValue([position]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const card = within(await screen.findByRole('group', { name: 'Your position' }));
  await card.findByText('7.5055534994');
  const lpAmount = screen.getByRole<HTMLInputElement>('textbox', { name: 'Redeem LP tokens' });
  fireEvent.change(lpAmount, { target: { value: '8' } });
  expect(lpAmount.getAttribute('aria-invalid')).toBe('true');

  fireEvent(document, new Event('visibilitychange'));
  await card.findByText('Positions unavailable');
  expect(card.queryByText('7.5055534994')).toBeNull();
  expect(card.queryByText('4.333333 dCBTC + 12.999999 cUSDC')).toBeNull();
  expect(screen.getByText('Available LP unknown')).toBeDefined();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Max' }).disabled).toBe(true);
  // An unknown balance limits nothing, so only the amount's form is checked.
  expect(lpAmount.getAttribute('aria-invalid')).toBe('false');

  fireEvent.click(card.getByRole('button', { name: 'Try again' }));
  await card.findByText('7.5055534994');
  expect(lpAmount.getAttribute('aria-invalid')).toBe('true');
});

it('shows no earlier position while a reopened pool reads it again', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const reread = Promise.withResolvers<Position[]>();
  client.positions.listPositions.mockResolvedValueOnce([position]).mockReturnValueOnce(reread.promise);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await screen.findByText('7.5055534994 LP available');
  fireEvent.click(screen.getByRole('button', { name: 'Change pool' }));
  fireEvent.click(screen.getByRole('button', { name: 'View pool dCBTC/cUSDC' }));

  const card = within(screen.getByRole('group', { name: 'Your position' }));
  expect(card.getByText('Loading your position…')).toBeDefined();
  expect(card.queryByText('7.5055534994')).toBeNull();
  expect(screen.getByText('Available LP unknown')).toBeDefined();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Max' }).disabled).toBe(true);

  await act(async () => {
    reread.resolve([{ ...position, lpAvailable: '1' }]);
    await reread.promise;
  });
  expect(screen.getByText('1 LP available')).toBeDefined();
  expect(client.positions.listPositions).toHaveBeenCalledTimes(2);
});

const reviewTime = Date.parse('2026-12-09T10:00:00.000Z');

afterEach(() => {
  vi.useRealTimers();
});

const listSnapshotReads = (client: ReturnType<typeof createClientForTest>) =>
  client.swaps.loadSwapSnapshot.mock.calls.map(([poolId, options]) => [poolId, Object.keys(options ?? {})]);

/** Wait for the venue’s deadline range before entering swap terms. */
async function openSwap(poolName = 'dCBTC/cUSDC') {
  fireEvent.click(await screen.findByRole('button', { name: `View pool ${poolName}` }));
  const form = screen.getByRole('form', { name: 'Swap' });
  await within(form).findByText(/seconds after the review\.$/);
  return form;
}

it('estimates a swap in both directions in the browser and sends the venue only the pool ID', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  expect(swap.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('27.198326');
  expect(swap.getByText('27.062335 cUSDC')).toBeDefined();
  expect(swap.getByText('0.03 dCBTC (30 bps)')).toBeDefined();
  expect(
    swap.getByText(/^Your browser calculated this estimate from the venue’s pool data, reported at/),
  ).toBeDefined();

  fireEvent.click(swap.getByRole('button', { name: '1%' }));
  expect(swap.getByText('26.926343 cUSDC')).toBeDefined();
  fireEvent.click(swap.getByRole('button', { name: 'Switch direction' }));
  const amountIn = swap.getByRole<HTMLInputElement>('textbox', { name: 'You pay cUSDC' });
  expect(amountIn.value).toBe('10');
  expect(swap.getByRole<HTMLInputElement>('textbox', { name: 'You receive dCBTC' }).value).toBe('3.2164403');
  expect(swap.getByText('3.1842759 dCBTC')).toBeDefined();
  expect(swap.getByText('0.03 cUSDC (30 bps)')).toBeDefined();
  fireEvent.change(amountIn, { target: { value: '10.1234567' } });
  expect(swap.getByText('Enter a positive amount with at most 6 decimal places.')).toBeDefined();
  fireEvent.change(amountIn, { target: { value: '12.5' } });
  fireEvent.change(swap.getByRole('textbox', { name: 'Settlement deadline (seconds)' }), { target: { value: '300' } });
  expect(swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(false);
  expect(listSnapshotReads(client)).toEqual([['btc-pool', ['signal']]]);
});

it('refuses a swap whose output rounds to zero', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([{ ...grantedPool, baseDecimals: 0 }]);
  renderPools(client);
  client.swaps.loadSwapSnapshot.mockResolvedValue(createSwapSnapshot('btc-pool', { baseDecimals: 0 }));
  const swap = within(await openSwap());
  fireEvent.click(swap.getByRole('button', { name: 'Switch direction' }));
  const amountIn = swap.getByRole('textbox', { name: 'You pay cUSDC' });
  fireEvent.change(amountIn, { target: { value: '1' } });
  const message = swap.getByText(
    'Try a different amount. The payout in dCBTC rounds to zero or the input is too large.',
  );
  expect(amountIn.getAttribute('aria-invalid')).toBe('true');
  expect(amountIn.getAttribute('aria-describedby')).toBe(message.id);
  expect(swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);
});

it('reviews the terms on one fresh venue snapshot and keeps them for an edit', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: reviewTime });
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.swaps.loadSwapSnapshot
    .mockResolvedValueOnce(createSwapSnapshot('btc-pool'))
    .mockResolvedValueOnce(
      createSwapSnapshot('btc-pool', { stateCid: 'state-reviewed-0123456789', quoteReserve: '330' }),
    );
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.change(swap.getByRole('textbox', { name: 'Settlement deadline (seconds)' }), {
    target: { value: '150.25' },
  });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));

  expect(await screen.findByRole('heading', { name: 'Review swap' })).toBe(document.activeElement);
  const review = within(screen.getByRole('group', { name: 'Review swap' }));
  const reviewedTexts = [
    '10 dCBTC',
    '29.918159 cUSDC',
    '29.768569 cUSDC',
    '0.03 dCBTC (30 bps)',
    '0.5%',
    '100 dCBTC + 330 cUSDC',
    'The pool state changed since your estimate.',
    'Reviewing this swap does not lock funds. Signing is not available yet.',
  ];
  expect(reviewedTexts.filter((text) => !review.queryByText(text))).toEqual([]);
  expect(review.getByText('state-revi…456789').getAttribute('title')).toBe('state-reviewed-0123456789');
  const settlementDeadline = new Date(reviewTime + 150_250);
  expect(review.getByText(settlementDeadline.toLocaleString()).getAttribute('dateTime')).toBe(
    '2026-12-09T10:02:30.250Z',
  );

  fireEvent.click(review.getByRole('button', { name: 'Edit swap' }));
  expect(screen.getByRole('heading', { name: 'Swap' })).toBe(document.activeElement);
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'You pay dCBTC' }).value).toBe('10');
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Settlement deadline (seconds)' }).value).toBe('150.25');
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('29.918159');
  expect(screen.getByText('29.768569 cUSDC')).toBeDefined();
  expect(listSnapshotReads(client)).toEqual([
    ['btc-pool', ['signal']],
    ['btc-pool', ['signal']],
  ]);
});

it('accepts any deadline in a venue range without a whole minute and shows when it passes on the venue’s clock', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.swaps.loadSwapSnapshot.mockResolvedValue(
    createSwapSnapshot('btc-pool', { minDeadlineMs: 61_500, maxDeadlineMs: 89_250, reportedAtMs: reviewTime }),
  );
  const swap = within(await openSwap());
  const deadline = swap.getByRole<HTMLInputElement>('textbox', { name: 'Settlement deadline (seconds)' });
  const submit = swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' });
  expect(deadline.value).toBe('89.25');
  expect(swap.getByText('From 61.5 to 89.25 seconds after the review.')).toBeDefined();
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  const outsideRange = ['61.4', '89.251', '61.5001', '1e2', ''];
  const outsideRangeStates = outsideRange.map((value) => {
    fireEvent.change(deadline, { target: { value } });
    return { invalid: deadline.getAttribute('aria-invalid'), disabled: submit.disabled };
  });
  expect(outsideRangeStates).toEqual(outsideRange.map(() => ({ invalid: 'true', disabled: true })));
  fireEvent.change(deadline, { target: { value: '61.5' } });
  expect(deadline.getAttribute('aria-invalid')).toBe('false');

  // The browser's clock runs five minutes ahead of the venue's.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: reviewTime + 300_000 });
  fireEvent.click(submit);
  await act(() => vi.advanceTimersByTimeAsync(0));
  const review = within(screen.getByRole('group', { name: 'Review swap' }));
  expect(review.getByText(new Date(reviewTime + 61_500).toLocaleString()).getAttribute('dateTime')).toBe(
    '2026-12-09T10:01:01.500Z',
  );
  act(() => {
    vi.advanceTimersByTime(61_499);
  });
  expect(review.queryByRole('alert')).toBeNull();
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(review.getByRole('alert').textContent).toBe(
    'The settlement deadline passed. Edit the swap to review new terms.',
  );
});

it('caps an extraordinarily high deadline limit at the latest Canton ledger timestamp', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: reviewTime });
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.swaps.loadSwapSnapshot.mockResolvedValue(
    createSwapSnapshot('btc-pool', { maxDeadlineMs: Number.MAX_SAFE_INTEGER }),
  );
  const swap = within(await openSwap());
  expect(swap.getByText('From 120 to 251605490399.999 seconds after the review.')).toBeDefined();
  const deadline = swap.getByRole<HTMLInputElement>('textbox', { name: 'Settlement deadline (seconds)' });
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  const pastLedgerTime = ['9007199254740.991', '251605490400'];
  const pastLedgerTimeStates = pastLedgerTime.map((value) => {
    fireEvent.change(deadline, { target: { value } });
    return deadline.getAttribute('aria-invalid');
  });
  expect(pastLedgerTimeStates).toEqual(['true', 'true']);
  fireEvent.change(deadline, { target: { value: '251605490399.999' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));

  const review = within(await screen.findByRole('group', { name: 'Review swap' }));
  const settlementDeadline = new Date('9999-12-31T23:59:59.999Z');
  expect(review.getByText(settlementDeadline.toLocaleString()).getAttribute('dateTime')).toBe(
    '9999-12-31T23:59:59.999Z',
  );
});

it('marks an open review changed when a refresh reports another pool state, not when it reports the same one', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  const review = within(await screen.findByRole('group', { name: 'Review swap' }));

  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => {
    expect(client.swaps.loadSwapSnapshot).toHaveBeenCalledTimes(3);
  });
  expect(review.queryByRole('alert')).toBeNull();

  client.swaps.loadSwapSnapshot.mockResolvedValueOnce(
    createSwapSnapshot('btc-pool', { stateCid: 'state-after-review', quoteReserve: '330' }),
  );
  fireEvent(document, new Event('visibilitychange'));
  expect((await review.findByRole('alert')).textContent).toBe(
    'The pool state or the fee changed after your review. Edit the swap to review new terms.',
  );
  expect(review.getByText('27.198326 cUSDC')).toBeDefined();
  expect(review.queryByText('Reviewing this swap does not lock funds. Signing is not available yet.')).toBeNull();

  fireEvent.click(review.getByRole('button', { name: 'Edit swap' }));
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('29.918159');
});

it('clears a failed review’s error once a later read succeeds', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.change(swap.getByRole('textbox', { name: 'Settlement deadline (seconds)' }), { target: { value: '300' } });
  client.swaps.loadSwapSnapshot.mockResolvedValueOnce(createSwapSnapshot('btc-pool', { maxDeadlineMs: 200_000 }));
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  expect(await screen.findByText('Could not review the swap')).toBeDefined();

  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => {
    expect(screen.queryByText('Could not review the swap')).toBeNull();
  });
  expect(swap.getByRole<HTMLInputElement>('textbox', { name: 'You pay dCBTC' }).value).toBe('10');
});

it('clears a failed review’s error when the trader loses the grant', async () => {
  const client = createClientForTest();
  client.pools.listPools
    .mockResolvedValueOnce([grantedPool])
    .mockResolvedValue([{ ...grantedPool, hasPoolAccess: false }]);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.change(swap.getByRole('textbox', { name: 'Settlement deadline (seconds)' }), { target: { value: '300' } });
  client.swaps.loadSwapSnapshot
    .mockResolvedValueOnce(createSwapSnapshot('btc-pool', { maxDeadlineMs: 200_000 }))
    .mockReturnValueOnce(new Promise(() => undefined));
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  expect(await screen.findByText('Could not review the swap')).toBeDefined();

  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Access required');
  expect(screen.queryByText('Could not review the swap')).toBeNull();
});

it('reviews a new fee and reserves in another notation for the same pool state', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.swaps.loadSwapSnapshot
    .mockResolvedValueOnce(createSwapSnapshot('btc-pool'))
    .mockResolvedValueOnce(
      createSwapSnapshot('btc-pool', { baseReserve: '100.0000000000', quoteReserve: '300.000', feeBps: 50 }),
    );
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));

  const review = within(await screen.findByRole('group', { name: 'Review swap' }));
  expect(review.getByText('27.148703 cUSDC')).toBeDefined();
  expect(review.getByText('0.05 dCBTC (50 bps)')).toBeDefined();
  expect(review.getByText('100 dCBTC + 300 cUSDC')).toBeDefined();
  expect(review.getByText('The fee changed since your estimate.')).toBeDefined();
});

it('refuses a review when the venue reports other reserves for the same pool state', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.swaps.loadSwapSnapshot
    .mockResolvedValueOnce(createSwapSnapshot('btc-pool'))
    .mockResolvedValueOnce(createSwapSnapshot('btc-pool', { quoteReserve: '330' }));
  const swap = within(await openSwap());
  const amountIn = swap.getByRole<HTMLInputElement>('textbox', { name: 'You pay dCBTC' });
  fireEvent.change(amountIn, { target: { value: '10' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));

  expect(await screen.findByText(swapReservesConflictMessage)).toBeDefined();
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  expect(amountIn.value).toBe('10');
  expect(listSnapshotReads(client)).toEqual([
    ['btc-pool', ['signal']],
    ['btc-pool', ['signal']],
  ]);
});

it('discards the review when a refresh fails and shows none after a retry', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  await screen.findByRole('group', { name: 'Review swap' });

  client.swaps.loadSwapSnapshot.mockRejectedValueOnce(
    new DexClientError('http', 'The trader has no grant for this pool.', { status: 403 }),
  );
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('The trader has no grant for this pool.');
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  const form = within(screen.getByRole('form', { name: 'Swap' }));
  expect(form.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('');
  expect(form.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await form.findByText('27.062335 cUSDC');
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  expect(form.getByRole<HTMLInputElement>('textbox', { name: 'You pay dCBTC' }).value).toBe('10');
});

it('hides the estimate when the review read is denied and reviews only after a new read succeeds', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  const amountOut = swap.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' });
  const submit = swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' });
  expect(amountOut.value).toBe('27.198326');

  client.swaps.loadSwapSnapshot.mockRejectedValueOnce(
    new DexClientError('http', 'The venue denied the refreshed swap snapshot.', { status: 403 }),
  );
  fireEvent.click(submit);
  await screen.findByText('The venue denied the refreshed swap snapshot.');
  expect(screen.getByText(swapSnapshotLoadErrorMessage)).toBeDefined();
  expect(screen.queryByText('Could not review the swap')).toBeNull();
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  expect(amountOut.value).toBe('');
  expect(swap.queryByText('27.062335 cUSDC')).toBeNull();
  expect(swap.queryByText(/^Your browser calculated this estimate/)).toBeNull();
  expect(submit.disabled).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Swap' }));
  expect(client.swaps.loadSwapSnapshot).toHaveBeenCalledTimes(2);

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await swap.findByText('27.062335 cUSDC');
  expect(amountOut.value).toBe('27.198326');
  expect(screen.queryByText('The venue denied the refreshed swap snapshot.')).toBeNull();
  fireEvent.click(submit);
  expect(await screen.findByRole('group', { name: 'Review swap' })).toBeDefined();
  expect(listSnapshotReads(client)).toEqual([
    ['btc-pool', ['signal']],
    ['btc-pool', ['signal']],
    ['btc-pool', ['signal']],
    ['btc-pool', ['signal']],
  ]);
});

it('hides the state shown at a denied review read, also when a refresh arrived during the read', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  const amountOut = swap.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' });
  const reviewRead = Promise.withResolvers<SwapSnapshot>();
  client.swaps.loadSwapSnapshot
    .mockReturnValueOnce(reviewRead.promise)
    .mockResolvedValueOnce(createSwapSnapshot('btc-pool', { stateCid: 'state-refreshed', quoteReserve: '330' }));
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => {
    expect(amountOut.value).toBe('29.918159');
  });

  await act(async () => {
    reviewRead.reject(new DexClientError('http', 'Forbidden', { status: 403 }));
    await reviewRead.promise.catch(() => undefined);
  });
  expect(screen.getByText('Forbidden')).toBeDefined();
  expect(amountOut.value).toBe('');
  expect(swap.queryByText('29.768569 cUSDC')).toBeNull();
  expect(swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => {
    expect(amountOut.value).toBe('27.198326');
  });
});

it('keeps the focus in another ticket when a failed refresh discards the review', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  // Opening the review moves the focus to its heading after the render, so wait for that before moving it.
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Review swap' }));
  });
  const depositAmount = screen.getByRole('textbox', { name: 'Deposit cUSDC' });
  depositAmount.focus();

  client.swaps.loadSwapSnapshot.mockRejectedValueOnce(new Error('Pool state unavailable'));
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Pool state unavailable');
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  expect(document.activeElement).toBe(depositAmount);
});

it('hides the old pool state and review after a lost grant until a new read arrives', async () => {
  const client = createClientForTest();
  client.pools.listPools
    .mockResolvedValueOnce([grantedPool])
    .mockResolvedValueOnce([{ ...grantedPool, hasPoolAccess: false }])
    .mockResolvedValue([grantedPool]);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  await screen.findByRole('group', { name: 'Review swap' });

  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Access required');
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  const form = within(screen.getByRole('form', { name: 'Swap' }));
  const amountOut = form.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' });
  expect(amountOut.value).toBe('');
  expect(form.getByText(deadlineRangeUnavailableMessage)).toBeDefined();

  const reread = Promise.withResolvers<SwapSnapshot>();
  client.swaps.loadSwapSnapshot.mockReturnValueOnce(reread.promise);
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Access approved');
  expect(form.getByText('Loading pool data from the venue…')).toBeDefined();
  expect(amountOut.value).toBe('');
  expect(form.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);

  await act(async () => {
    reread.resolve(createSwapSnapshot('btc-pool', { stateCid: 'state-restored-grant', quoteReserve: '330' }));
    await reread.promise;
  });
  expect(amountOut.value).toBe('29.918159');
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
});

it('ignores a pending refresh after the venue denies the review read', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  const reviewRead = Promise.withResolvers<SwapSnapshot>();
  const refresh = Promise.withResolvers<SwapSnapshot>();
  client.swaps.loadSwapSnapshot.mockReturnValueOnce(reviewRead.promise).mockReturnValueOnce(refresh.promise);
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  fireEvent(document, new Event('visibilitychange'));

  await act(async () => {
    reviewRead.reject(new DexClientError('http', 'Forbidden', { status: 403 }));
    await reviewRead.promise.catch(() => undefined);
  });
  await act(async () => {
    refresh.resolve(createSwapSnapshot('btc-pool', { stateCid: 'state-before-denial', quoteReserve: '330' }));
    await refresh.promise;
  });

  expect(screen.getByText('Forbidden')).toBeDefined();
  expect(swap.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('');
  expect(swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await swap.findByText('27.062335 cUSDC');
});

it('discards a review read started before a lost grant when access returns', async () => {
  const client = createClientForTest();
  client.pools.listPools
    .mockResolvedValueOnce([grantedPool])
    .mockResolvedValueOnce([{ ...grantedPool, hasPoolAccess: false }])
    .mockResolvedValue([grantedPool]);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  const reviewRead = Promise.withResolvers<SwapSnapshot>();
  client.swaps.loadSwapSnapshot.mockReturnValueOnce(reviewRead.promise);
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Access required');

  const freshRead = Promise.withResolvers<SwapSnapshot>();
  client.swaps.loadSwapSnapshot.mockReturnValueOnce(freshRead.promise);
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Access approved');
  await act(async () => {
    reviewRead.resolve(createSwapSnapshot('btc-pool'));
    await reviewRead.promise;
  });

  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  expect(swap.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('');
  expect(swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);

  await act(async () => {
    freshRead.resolve(
      createSwapSnapshot('btc-pool', { stateCid: 'state-after-restoring-access', quoteReserve: '330' }),
    );
    await freshRead.promise;
  });
  await swap.findByText('29.768569 cUSDC');
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
});

it.each([
  ['the estimate', false, false],
  ['an open review', true, false],
  ['the estimate after a different pool state appeared', false, true],
] as const)(
  'clears %s when a refresh reports different reserves for a known pool state',
  async (_label, inReview, stateChanged) => {
    const client = createClientForTest();
    client.pools.listPools.mockResolvedValue(pools);
    renderPools(client);
    const swap = within(await openSwap());
    fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });

    client.swaps.loadSwapSnapshot.mockResolvedValueOnce(createSwapSnapshot('btc-pool', { feeBps: 50 }));
    fireEvent(document, new Event('visibilitychange'));
    await swap.findByText('0.05 dCBTC (50 bps)');

    if (inReview) {
      client.swaps.loadSwapSnapshot.mockResolvedValueOnce(createSwapSnapshot('btc-pool', { feeBps: 50 }));
      fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
      await screen.findByRole('group', { name: 'Review swap' });
    }
    if (stateChanged) {
      client.swaps.loadSwapSnapshot.mockResolvedValueOnce(
        createSwapSnapshot('btc-pool', { stateCid: 'state-new', quoteReserve: '330' }),
      );
      fireEvent(document, new Event('visibilitychange'));
      await swap.findByText('29.768569 cUSDC');
    }
    client.swaps.loadSwapSnapshot.mockResolvedValueOnce(createSwapSnapshot('btc-pool', { quoteReserve: '330' }));
    fireEvent(document, new Event('visibilitychange'));

    await screen.findByText(swapReservesConflictMessage);
    expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
    const form = within(screen.getByRole('form', { name: 'Swap' }));
    expect(form.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('');
    expect(form.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);
  },
);

it('reads no pool state without a grant and starts the next pool with an empty swap', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.click(screen.getByRole('button', { name: 'Change pool' }));
  fireEvent.click(screen.getByRole('button', { name: 'View pool deXAU/cUSDC' }));

  const form = within(screen.getByRole('form', { name: 'Swap' }));
  expect(form.getByRole<HTMLInputElement>('textbox', { name: 'You pay deXAU' }).value).toBe('');
  expect(form.getByText(deadlineRangeUnavailableMessage)).toBeDefined();
  expect(form.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);
  expect(listSnapshotReads(client)).toEqual([['btc-pool', ['signal']]]);
});
