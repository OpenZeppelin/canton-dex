import type { DexClient } from '@canton-dex/client';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { saveActivityReference } from '../../app/activityReferences';
import { WalletConnectionProvider } from '../../app/walletConnection';
import { clickButton, clientForTest, createOnboardingIn, selectTab, signer } from '../../test/onboarding';
import { createSnapWalletForTest, createWalletConnectionForTest } from '../../test/wallets';
import { Faucet } from '../faucet/Faucet';
import { AccountActivity } from './AccountActivity';

const amounts = [{ instrumentId: 'BASE', amount: '10' }];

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
  client.faucet.prepareClaim.mockResolvedValue({
    grantId: 'grant-1',
    amounts,
    preparedTransaction: 'prepared-transaction',
    hash: 'hash',
    expiresAt: new Date(Date.now() + 45_000).toISOString(),
  });
  client.faucet.submitClaim.mockResolvedValue({ grantId: 'grant-1', amounts });
  client.faucet.loadClaim.mockResolvedValue({ grantId: 'grant-1', amounts });
  const wallet = createSnapWalletForTest();
  wallet.signClaim.mockResolvedValue({ signature: 'signed', fingerprint: signer.fingerprint });
  const connection = createWalletConnectionForTest('trader');
  connection.setSnapshot({ snapSession: { wallet, isCurrent: () => true } });
  renderActivity(client, connection, <Faucet client={client} onClaimActive={vi.fn()} />);
  await selectTab('Faucet claims');
  await screen.findByText('No faucet claims recorded in this browser.');

  await clickButton('Prepare claim');
  await clickButton('Sign and claim');
  const row = within(await screen.findByRole('group', { name: 'Faucet claim grant-1' }));
  expect(await row.findByText('Claimed 10 BASE')).toBeDefined();
});

it('checks one page of recorded claims at a time and keeps the other rows when one check fails', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  for (let index = 0; index <= 10; index++) {
    vi.setSystemTime(index * 1000);
    saveActivityReference('trader', { kind: 'claim', id: `grant-${String(index)}` });
  }
  vi.useRealTimers();
  const client = clientForTest();
  client.faucet.loadClaim.mockImplementation((grantId) => {
    if (grantId === 'grant-10') return Promise.reject(new Error('Your venue access was revoked.'));
    return Promise.resolve(grantId === 'grant-9' ? null : { grantId, amounts });
  });
  renderActivity(client);
  await selectTab('Faucet claims');

  const failed = within(await screen.findByRole('group', { name: 'Faucet claim grant-10' }));
  expect(await failed.findByText('Your venue access was revoked.')).toBeDefined();
  const unrecorded = within(screen.getByRole('group', { name: 'Faucet claim grant-9' }));
  expect(await unrecorded.findByText('Canton has not recorded this claim')).toBeDefined();
  expect(unrecorded.getByRole('button', { name: 'Check again' })).toBeDefined();
  const claimed = within(screen.getByRole('group', { name: 'Faucet claim grant-1' }));
  expect(await claimed.findByText('Claimed 10 BASE')).toBeDefined();
  expect(screen.queryByRole('group', { name: 'Faucet claim grant-0' })).toBeNull();
  expect(client.faucet.loadClaim).toHaveBeenCalledTimes(10);

  client.faucet.loadClaim.mockResolvedValueOnce({ grantId: 'grant-10', amounts });
  fireEvent.click(failed.getByRole('button', { name: 'Try again' }));
  expect(await failed.findByText('Claimed 10 BASE')).toBeDefined();
  await clickButton('Load more');
  await screen.findByRole('group', { name: 'Faucet claim grant-0' });
  await waitFor(() => {
    expect(client.faucet.loadClaim).toHaveBeenCalledTimes(12);
  });
});
