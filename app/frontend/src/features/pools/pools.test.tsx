import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { createClientForTest, createPoolForTest } from '../../test/client';
import { TraderPools } from './TraderPools';

const grantedPool = createPoolForTest('btc-pool', 'dCBTC');
const pools = [grantedPool, { ...createPoolForTest('gold-pool', 'deXAU'), hasPoolAccess: false }];

it('lists every pool with the trader’s access to it', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  render(<TraderPools client={client} />);
  const bitcoinCard = within(await screen.findByRole('group', { name: 'dCBTC/cUSDC' }));
  const goldCard = within(screen.getByRole('group', { name: 'deXAU/cUSDC' }));
  expect(bitcoinCard.getByText('Access approved')).toBeDefined();
  expect(goldCard.getByText('Access required')).toBeDefined();
});

it.each([
  ['a granted pool', 'dCBTC'],
  ['a pool without a grant', 'deXAU'],
])('opens an editable deposit form with Deposit disabled for %s', async (_case, baseSymbol) => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  render(<TraderPools client={client} />);
  const name = `${baseSymbol}/cUSDC`;
  fireEvent.click(await screen.findByRole('button', { name: `View pool ${name}` }));
  expect(screen.getByRole('heading', { level: 1, name })).toBe(document.activeElement);
  const deposit = screen.getByRole('form', { name: 'Provide liquidity' });
  const baseAmount = within(deposit).getByRole<HTMLInputElement>('textbox', { name: `Base amount (${baseSymbol})` });
  const quoteAmount = within(deposit).getByRole<HTMLInputElement>('textbox', { name: 'Quote amount (cUSDC)' });
  fireEvent.change(baseAmount, { target: { value: '0.25' } });
  fireEvent.change(quoteAmount, { target: { value: '100.5' } });
  expect(baseAmount.value).toBe('0.25');
  expect(quoteAmount.value).toBe('100.5');
  expect(within(deposit).getByRole<HTMLButtonElement>('button', { name: 'Deposit' }).disabled).toBe(true);
  expect(fireEvent.submit(deposit)).toBe(false);
});

it('opens the next pool with an empty form after a return to the catalogue', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  render(<TraderPools client={client} />);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Quote amount (cUSDC)' }), { target: { value: '100.5' } });
  fireEvent.click(screen.getByRole('button', { name: 'All pools' }));
  fireEvent.click(screen.getByRole('button', { name: 'View pool deXAU/cUSDC' }));
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Quote amount (cUSDC)' }).value).toBe('');
});

it.each(['initial load', 'refresh'])(
  'shows the empty catalogue only after a successful read when the %s fails',
  async (read) => {
    const client = createClientForTest();
    if (read === 'refresh') client.pools.listPools.mockResolvedValueOnce([]);
    client.pools.listPools.mockRejectedValueOnce(new Error('Catalogue unavailable')).mockResolvedValue([]);
    render(<TraderPools client={client} />);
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
    .mockResolvedValue([{ ...grantedPool, hasPoolAccess: false }]);
  render(<TraderPools client={client} />);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const baseAmount = screen.getByRole<HTMLInputElement>('textbox', { name: 'Base amount (dCBTC)' });
  fireEvent.change(baseAmount, { target: { value: '1.25' } });
  expect(screen.getByText('Access approved')).toBeDefined();

  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Catalogue unavailable');
  expect(screen.queryByText('Access approved')).toBeNull();
  expect(screen.getByText('Access unavailable')).toBeDefined();

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('Access required');
  expect(baseAmount.value).toBe('1.25');
});
