import { createWalletConnection, type CantonWallet } from '@canton-dex/client/wallets';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MetaMaskConnection, WalletConnectionProvider } from '../../app/walletConnection';
import { clickButton, clientForTest, onboardingIn, signer } from '../../test/onboarding';
import { Faucet } from './Faucet';

it('recovers the signed claim from its receipt when the submission response is lost', async () => {
  const client = clientForTest();
  vi.spyOn(client.onboarding, 'mine').mockResolvedValue(onboardingIn('COMPLETED'));
  const instrument = { instrumentId: 'BASE', decimals: 6, defaultAmount: '10', maxAmount: '20' };
  const amounts = [{ instrumentId: 'BASE', amount: '10' }];
  const prepared = { grantId: 'grant', amounts, hash: 'hash', expiresAt: new Date(Date.now() + 45000).toISOString() };
  vi.spyOn(client.faucet, 'instruments').mockResolvedValue([instrument]);
  vi.spyOn(client.faucet, 'balances').mockResolvedValue([]);
  const prepare = vi.spyOn(client.faucet, 'prepare').mockResolvedValue(prepared);
  const submit = vi.spyOn(client.faucet, 'submit').mockRejectedValue(new Error('Lost response'));
  const receipt = vi.spyOn(client.faucet, 'receipt').mockResolvedValue({ grantId: 'grant', amounts });
  const signClaim = vi
    .fn<CantonWallet['signClaim']>()
    .mockResolvedValue({ signature: 'signed', fingerprint: signer.fingerprint });
  const connection = createWalletConnection('trader', () => ({
    status: () => Promise.resolve('connected'),
    connect: () => Promise.resolve(),
    subscribe: () => Promise.resolve(() => {}),
    publicKey: vi.fn<CantonWallet['publicKey']>(),
    signTopology: vi.fn<CantonWallet['signTopology']>(),
    signClaim,
  }));
  render(
    <WalletConnectionProvider identity="trader" connection={connection}>
      <MetaMaskConnection />
      <Faucet client={client} onClaimActive={vi.fn()} />
    </WalletConnectionProvider>,
  );
  await clickButton('Connect MetaMask');
  await screen.findByRole('button', { name: 'Disconnect MetaMask' });
  await screen.findByLabelText('BASE');
  await clickButton('Prepare claim');
  await screen.findByRole('heading', { name: 'Review claim' });
  expect(prepare).toHaveBeenCalledExactlyOnceWith({ amounts });
  await clickButton('Sign and claim');
  await screen.findByText(/Claim confirmed.*10 BASE/);
  expect(signClaim).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledExactlyOnceWith({ grantId: 'grant', signature: 'signed' });
  expect(receipt).toHaveBeenCalledExactlyOnceWith('grant');
});
