import type { DexClient } from '@canton-dex/client';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { WalletConnectionProvider } from '../../app/walletConnection';
import { createClientForTest, createPoolForTest } from '../../test/client';
import { TraderPools } from './TraderPools';

const grantedPool = createPoolForTest('btc-pool', 'dCBTC', '100000.1234567891');
const pools = [grantedPool, { ...createPoolForTest('gold-pool', 'deXAU'), hasPoolAccess: false }];

function renderPools(client: DexClient) {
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
