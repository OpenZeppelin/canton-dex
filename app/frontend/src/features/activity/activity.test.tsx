import { DexClientError, type DexClient } from '@canton-dex/client';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { listActivityIds, listActivityRecords, saveActivityReference } from '../../app/activityReferences';
import { WalletConnectionProvider } from '../../app/walletConnection';
import {
  clickButton,
  clientForTest,
  closeRequestDetails,
  createOnboardingIn,
  openRequestDetails,
  selectTab,
  signer,
} from '../../test/onboarding';
import { createSnapWalletForTest, createWalletConnectionForTest } from '../../test/wallets';
import { Faucet } from '../faucet/Faucet';
import { AccountActivity } from './AccountActivity';

const amounts = [{ instrumentId: 'BASE', amount: '10' }];
const bitcoinPool = { poolId: 'btc-pool', baseSymbol: 'dCBTC', quoteSymbol: 'cUSDC' };
const settled = {
  outcome: 'settled',
  baseAmount: '0.0002',
  quoteAmount: '19.606156',
  lpAmount: '0.0019',
  settledAt: '2026-12-09T12:00:00Z',
} as const;

function renderActivity(client: DexClient, connection = createWalletConnectionForTest('trader'), page?: ReactNode) {
  render(
    <WalletConnectionProvider identity="trader" connection={connection}>
      {page}
      <AccountActivity client={client} />
    </WalletConnectionProvider>,
  );
}

it('adds a faucet claim to the open activity list when the trader sends it, with its receipt', async () => {
  const client = clientForTest();
  client.onboarding.loadOwnOnboarding.mockResolvedValue(createOnboardingIn('COMPLETED'));
  client.faucet.listInstruments.mockResolvedValue([
    { instrumentId: 'BASE', decimals: 6, defaultAmount: '10', maxAmount: '20' },
  ]);
  client.faucet.listBalances.mockResolvedValue([]);
  client.faucet.prepareSnapClaim.mockResolvedValue({
    grantId: 'grant-1',
    amounts,
    preparedTransaction: 'prepared-transaction',
    hash: 'hash',
    expiresAt: new Date(Date.now() + 45_000).toISOString(),
  });
  client.faucet.submitSnapClaim.mockResolvedValue({ grantId: 'grant-1', amounts });
  client.faucet.listClaims.mockResolvedValue([{ grantId: 'grant-1', amounts }]);
  const wallet = createSnapWalletForTest();
  wallet.signClaim.mockResolvedValue({ signature: 'signed', fingerprint: signer.fingerprint });
  const connection = createWalletConnectionForTest('trader');
  connection.setSnapshot({ snapSession: { wallet, isCurrent: () => true } });
  renderActivity(client, connection, <Faucet client={client} onClaimActive={vi.fn()} />);
  await selectTab('Faucet claims');
  await screen.findByText('No faucet claims recorded in this browser.');

  await clickButton('Prepare claim');
  await clickButton('Sign and claim');
  const claim = await openRequestDetails('grant-1');
  expect(await claim.findByText('Claimed 10 BASE')).toBeDefined();
  expect(claim.getByRole('heading', { name: 'Faucet claim grant-1' })).toBeDefined();
});

it.each([
  ['queued', { outcome: 'queued' }, 'Queued', true],
  [
    'deferred',
    { outcome: 'deferred', cause: 'Limit', deferrals: 1, retryAt: '2026-12-09T12:00:00Z' },
    'Deferred (Limit), 1 of 3',
    true,
  ],
  [
    'settled',
    { outcome: 'settled', baseAmount: '1', quoteAmount: '2', lpAmount: '3', settledAt: '2026-12-09T12:00:00Z' },
    'Settled',
    false,
  ],
  [
    'returning its funds',
    { outcome: 'not-settled', reason: 'Limit', cause: 'BelowMinLpOut', funds: 'returning' },
    'Not settled (BelowMinLpOut), funds returning',
    true,
  ],
  [
    'not settled',
    { outcome: 'not-settled', reason: 'Limit', cause: 'BelowMinLpOut', funds: 'returned' },
    'Not settled (BelowMinLpOut), funds returned',
    false,
  ],
] as const)('shows the result of a recorded deposit %s', async (_case, result, text, recheck) => {
  saveActivityReference('trader', { kind: 'deposit', id: 'request-1' });
  const client = clientForTest();
  client.depositRequests.reconcileDeposit.mockResolvedValue({ outcome: 'confirmed', requestId: 'request-1', result });
  renderActivity(client);
  await selectTab('Deposits');
  const details = await openRequestDetails('request-1');
  expect(await details.findByText(text)).toBeDefined();
  expect(details.getByRole('heading', { name: 'Deposit request request-1' })).toBeDefined();
  expect(details.queryByRole('button', { name: 'Check again' }) !== null).toBe(recheck);
});

it('reads one page of claim receipts per request and retries a failed page', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  for (let index = 0; index <= 10; index++) {
    vi.setSystemTime(index * 1000);
    saveActivityReference('trader', { kind: 'claim', id: `grant-${String(index)}` });
  }
  vi.useRealTimers();
  const client = clientForTest();
  client.faucet.listClaims
    .mockRejectedValueOnce(new Error('The venue did not respond.'))
    .mockImplementation((ids) =>
      Promise.resolve(ids.filter((id) => id !== 'grant-9').map((grantId) => ({ grantId, amounts }))),
    );
  renderActivity(client);
  await selectTab('Faucet claims');

  await screen.findByText('The venue did not respond.');
  expect(client.faucet.listClaims).toHaveBeenCalledOnce();
  expect(client.faucet.listClaims.mock.calls[0]?.[0]).toEqual(
    Array.from({ length: 10 }, (_, index) => `grant-${String(10 - index)}`),
  );
  await clickButton('Try again');
  const unrecorded = await openRequestDetails('grant-9');
  expect(await unrecorded.findByText('Canton has not recorded this claim')).toBeDefined();
  expect(unrecorded.getByRole('button', { name: 'Check again' })).toBeDefined();
  closeRequestDetails();
  const claimed = await openRequestDetails('grant-1');
  expect(await claimed.findByText('Claimed 10 BASE')).toBeDefined();
  closeRequestDetails();
  expect(screen.queryByTitle('grant-0')).toBeNull();
  await clickButton('Older');
  await screen.findByTitle('grant-0');
  expect(client.faucet.listClaims).toHaveBeenCalledTimes(3);
  expect(client.faucet.listClaims.mock.lastCall?.[0]).toEqual(['grant-0']);
  expect(screen.queryByTitle('grant-1')).toBeNull();
});

it('shows the pool and the token symbols that this browser recorded with a deposit', async () => {
  saveActivityReference('trader', { kind: 'deposit', id: 'request-1', pool: bitcoinPool });
  const client = clientForTest();
  client.depositRequests.reconcileDeposit.mockResolvedValue({
    outcome: 'confirmed',
    requestId: 'request-1',
    result: settled,
  });
  renderActivity(client);
  await selectTab('Deposits');
  const table = within(await screen.findByRole('table', { name: 'Deposits' }));
  expect(await table.findByText('0.0002 dCBTC')).toBeDefined();
  expect(table.getByText('19.606156 cUSDC')).toBeDefined();
  expect(table.getByText('dCBTC/cUSDC')).toBeDefined();
  const details = await openRequestDetails('request-1');
  expect(details.getByText('btc-pool')).toBeDefined();
  expect(details.getByText(/^Deposited 0\.0002 dCBTC \+ 19\.606156 cUSDC for 0\.0019 LP/)).toBeDefined();
});

it('names the tokens of a withdrawal recorded without a pool by their side of the pool, not by a guess', async () => {
  localStorage.setItem(JSON.stringify(['activity', 'trader', 'withdrawal', 'request-1']), '1000');
  const client = clientForTest();
  client.withdrawalRequests.reconcileWithdrawal.mockResolvedValue({
    outcome: 'confirmed',
    requestId: 'request-1',
    result: settled,
  });
  renderActivity(client);
  await selectTab('Withdrawals');
  const table = within(await screen.findByRole('table', { name: 'Withdrawals' }));
  expect(await table.findByText('0.0002 base token')).toBeDefined();
  expect(table.getByText('19.606156 quote token')).toBeDefined();
  const details = await openRequestDetails('request-1');
  expect(details.getByText('Not recorded in this browser')).toBeDefined();
  expect(details.queryByText('Pool ID')).toBeNull();
});

it('adds the pool to a record from an earlier version of the app and keeps its place in the list', () => {
  const key = JSON.stringify(['activity', 'trader', 'deposit', 'request-1']);
  localStorage.setItem(key, '1000');
  saveActivityReference('trader', { kind: 'deposit', id: 'request-2', pool: bitcoinPool });
  saveActivityReference('trader', { kind: 'deposit', id: 'request-1', pool: bitcoinPool });
  saveActivityReference('trader', { kind: 'deposit', id: 'request-1', pool: { ...bitcoinPool, poolId: 'other' } });
  expect(listActivityRecords('trader', 'deposit')).toEqual([
    { id: 'request-2', pool: bitcoinPool },
    { id: 'request-1', pool: bitcoinPool },
  ]);
  expect(JSON.parse(localStorage.getItem(key) ?? '')).toEqual({ recordedAt: 1000, pool: bitcoinPool });
});

it('shows a withdrawal unknown to the venue as unavailable, keeps its reference and checks it again', async () => {
  saveActivityReference('trader', { kind: 'withdrawal', id: 'request-1', pool: bitcoinPool });
  const client = clientForTest();
  const unavailable = new DexClientError('http', 'No withdrawal request with this ID', { status: 404 });
  client.withdrawalRequests.reconcileWithdrawal.mockRejectedValueOnce(unavailable).mockResolvedValue({
    outcome: 'confirmed',
    requestId: 'request-1',
    result: settled,
  });
  renderActivity(client);
  await selectTab('Withdrawals');
  const details = await openRequestDetails('request-1');
  expect(await details.findByText('Request unavailable')).toBeDefined();
  expect(details.getByText('The venue has no prepared request with this ID for your account')).toBeDefined();
  expect(details.getByText(/does not show whether the request expired/)).toBeDefined();
  expect(details.queryByText('Could not check the status')).toBeNull();
  expect(details.queryByText(unavailable.message)).toBeNull();
  expect(details.queryByRole('button', { name: /Remove/ })).toBeNull();
  expect(listActivityIds('trader', 'withdrawal')).toEqual(['request-1']);

  fireEvent.click(details.getByRole('button', { name: 'Check again' }));
  expect(await details.findByText('Settled')).toBeDefined();
  expect(client.withdrawalRequests.reconcileWithdrawal).toHaveBeenCalledTimes(2);
  expect(listActivityIds('trader', 'withdrawal')).toEqual(['request-1']);
});

it('reports any other failed check of a deposit as unknown, with a retry', async () => {
  saveActivityReference('trader', { kind: 'deposit', id: 'request-1', pool: bitcoinPool });
  const client = clientForTest();
  client.depositRequests.reconcileDeposit.mockRejectedValue(
    new DexClientError('http', 'Internal Server Error', { status: 500 }),
  );
  renderActivity(client);
  await selectTab('Deposits');
  const details = await openRequestDetails('request-1');
  expect(await details.findByText('Could not check the status')).toBeDefined();
  expect(details.getByText('Unknown')).toBeDefined();
  expect(details.getByRole('button', { name: 'Try again' })).toBeDefined();
  expect(details.queryByText('Request unavailable')).toBeNull();
});
