import type { Position } from '@canton-dex/client';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { WalletConnectionProvider } from '../../app/walletConnection';
import { createClientForTest, createPoolForTest } from '../../test/client';
import { TraderPools } from './TraderPools';
import type { RecordWithdrawalRequest } from './useRecordWithdrawalRequest';

const grantedPool = createPoolForTest('btc-pool', 'dCBTC', '100000.1234567891');
const pools = [grantedPool, { ...createPoolForTest('gold-pool', 'deXAU'), hasPoolAccess: false }];
const position: Position = {
  poolId: 'btc-pool',
  lpAvailable: '7.5055534994',
  lpLocked: '0',
  share: '0.0415335463',
  redemption: { baseAmount: '4.333333', quoteAmount: '12.999999' },
};

/** Renders the catalogue. The trader holds no LP unless a test says otherwise before it opens a pool. */
function renderPools(client: ReturnType<typeof createClientForTest>) {
  const recordWithdrawalRequest = vi.fn<RecordWithdrawalRequest>();
  client.positions.listPositions.mockResolvedValue([]);
  render(
    <WalletConnectionProvider identity="trader">
      <TraderPools client={client} recordWithdrawalRequest={recordWithdrawalRequest} />
    </WalletConnectionProvider>,
  );
  return { recordWithdrawalRequest };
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
  expect(withdraw.getByRole<HTMLButtonElement>('button', { name: 'Request withdrawal' }).disabled).toBe(false);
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

const reservedPool = {
  ...grantedPool,
  baseDecimals: 6,
  quoteDecimals: 6,
  reserves: { baseReserve: '104.333334', quoteReserve: '313', lpTokenSupply: '180.7106342562', lockedSupply: '100' },
};

it('estimates the payouts and their minimum at the chosen tolerance, then records the request', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([reservedPool]);
  const { recordWithdrawalRequest } = renderPools(client);
  client.positions.listPositions.mockResolvedValue([position]);
  recordWithdrawalRequest.mockResolvedValue({ requestId: 'withdrawal-1', acknowledge: vi.fn() });
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const withdraw = within(screen.getByRole('form', { name: 'Withdraw' }));
  await screen.findByText('7.5055534994 LP available');
  fireEvent.click(withdraw.getByRole('button', { name: 'Max' }));
  const estimate = within(withdraw.getByLabelText('Estimate'));
  expect(estimate.getByText('4.333333 dCBTC + 12.999999 cUSDC')).toBeDefined();
  expect(estimate.getByText('4.311666 dCBTC + 12.934999 cUSDC')).toBeDefined();
  expect(estimate.getByText('15 minutes of signing')).toBeDefined();

  fireEvent.click(withdraw.getByRole('button', { name: '1%' }));
  expect(withdraw.getByRole('button', { name: '1%' }).getAttribute('aria-pressed')).toBe('true');
  expect(estimate.getByText('4.289999 dCBTC + 12.869999 cUSDC')).toBeDefined();

  fireEvent.click(withdraw.getByRole('button', { name: 'Request withdrawal' }));
  expect(await withdraw.findByText('withdrawal-1')).toBeDefined();
  expect(recordWithdrawalRequest).toHaveBeenCalledExactlyOnceWith({
    poolId: 'btc-pool',
    lpAmount: '7.5055534994',
    toleranceBps: 100,
  });
  expect(withdraw.getByRole<HTMLInputElement>('textbox', { name: 'Redeem LP tokens' }).value).toBe('');
});

it('hides the withdrawal estimate after a failed catalogue refresh until a read succeeds', async () => {
  const client = createClientForTest();
  const moved = { ...reservedPool.reserves, baseReserve: '52.166667', quoteReserve: '156.5' };
  client.pools.listPools
    .mockResolvedValueOnce([reservedPool])
    .mockRejectedValueOnce(new Error('Catalogue unavailable'))
    .mockResolvedValue([{ ...reservedPool, reserves: moved }]);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([position]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const withdraw = within(screen.getByRole('form', { name: 'Withdraw' }));
  await screen.findByText('7.5055534994 LP available');
  fireEvent.click(withdraw.getByRole('button', { name: 'Max' }));
  expect(within(withdraw.getByLabelText('Estimate')).getByText('4.333333 dCBTC + 12.999999 cUSDC')).toBeDefined();

  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Catalogue unavailable');
  expect(withdraw.queryByLabelText('Estimate')).toBeNull();
  expect(withdraw.queryByText('4.333333 dCBTC + 12.999999 cUSDC')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  // The retried read moved the reserves, so the estimate is priced again from them.
  const estimate = within(await withdraw.findByLabelText('Estimate'));
  expect(estimate.getByText('2.166666 dCBTC + 6.499999 cUSDC')).toBeDefined();
});

it('does not record a withdrawal from a pool without a grant', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  const { recordWithdrawalRequest } = renderPools(client);
  client.positions.listPositions.mockResolvedValue([{ ...position, poolId: 'gold-pool' }]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool deXAU/cUSDC' }));
  await screen.findByText('7.5055534994 LP available');
  fireEvent.click(screen.getByRole('button', { name: 'Max' }));
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Request withdrawal' });
  expect(submit.disabled).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Withdraw' }));
  expect(recordWithdrawalRequest).not.toHaveBeenCalled();
});

it('keeps the terms and shows the error when recording fails', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([reservedPool]);
  const { recordWithdrawalRequest } = renderPools(client);
  client.positions.listPositions.mockResolvedValue([position]);
  recordWithdrawalRequest.mockRejectedValue(new Error('Venue unavailable'));
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await screen.findByText('7.5055534994 LP available');
  fireEvent.click(screen.getByRole('button', { name: 'Max' }));
  fireEvent.click(screen.getByRole('button', { name: 'Request withdrawal' }));
  expect(await screen.findByText('Venue unavailable')).toBeDefined();
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Redeem LP tokens' }).value).toBe('7.5055534994');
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
