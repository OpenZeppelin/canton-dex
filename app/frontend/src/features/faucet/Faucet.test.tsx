import type { CantonWallet, PartyWallet } from '@canton-dex/client/wallets';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { NavbarWallet, WalletConnectionProvider } from '../../app/walletConnection';
import { clickButton, clientForTest, onboardingIn, signer } from '../../test/onboarding';
import { walletConnectionForTest } from '../../test/wallets';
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
  const wallet: CantonWallet = {
    status: () => Promise.resolve('connected'),
    connect: () => Promise.resolve(),
    subscribe: () => Promise.resolve(() => {}),
    publicKey: vi.fn<CantonWallet['publicKey']>(),
    signTopology: vi.fn<CantonWallet['signTopology']>(),
    signClaim,
  };
  const connection = walletConnectionForTest('trader');
  connection.connect.mockImplementation(() => {
    connection.setSnapshot({ session: { wallet, isCurrent: () => true } });
    return Promise.resolve();
  });
  render(
    <WalletConnectionProvider identity="trader" connection={connection}>
      <NavbarWallet />
      <Faucet client={client} onClaimActive={vi.fn()} />
    </WalletConnectionProvider>,
  );
  await clickButton('Connect wallet');
  await clickButton('MetaMask + Canton Snap');
  await screen.findByRole('button', { name: 'Disconnect wallet' });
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

it('checks the ledger receipt after wallet approval without submitting the grant twice', async () => {
  const client = clientForTest();
  const partyId = 'trader::funded';
  const account = { ...onboardingIn('COMPLETED'), party: null, verifiedPartyId: partyId };
  vi.spyOn(client.onboarding, 'mine').mockResolvedValue(account);
  vi.spyOn(client.faucet, 'balances').mockResolvedValue([]);
  vi.spyOn(client.faucet, 'instruments').mockResolvedValue([
    { instrumentId: 'BASE', decimals: 6, defaultAmount: '10', maxAmount: '20' },
  ]);
  const amounts = [{ instrumentId: 'BASE', amount: '10' }];
  const registry = { templateId: 'rules', contractId: 'registry', createdEventBlob: 'blob' };
  const grant = {
    amounts,
    grantId: 'id',
    partyId,
    grantTemplateId: 'test-grant',
    grantContractId: 'grant',
    synchronizerId: 'sync',
    registry,
  };
  vi.spyOn(client.faucet, 'walletGrant').mockResolvedValue(grant);
  const receipt = vi
    .spyOn(client.faucet, 'receipt')
    .mockResolvedValueOnce(null)
    .mockResolvedValue({ grantId: grant.grantId, amounts });
  const approveTransaction = vi.fn<PartyWallet['approveTransaction']>().mockResolvedValue(undefined);
  const partyWallet: PartyWallet = {
    accounts: () => Promise.resolve([{ partyId, disabled: false, primary: true }]),
    requiresPrimary: true,
    connect: vi.fn(),
    approvePing: vi.fn(),
    approveTransaction,
    subscribe: () => () => {},
    dispose: vi.fn(),
  };
  const connection = walletConnectionForTest('trader');
  connection.setSnapshot({ partyWallet });
  render(
    <WalletConnectionProvider identity="trader" connection={connection}>
      <Faucet client={client} onClaimActive={vi.fn()} />
    </WalletConnectionProvider>,
  );
  await screen.findByLabelText('BASE');
  await clickButton('Prepare claim');
  await clickButton('Approve in wallet');
  await screen.findByText(/Canton has not recorded the claim/);
  expect(approveTransaction).toHaveBeenCalledExactlyOnceWith({
    commandId: 'id',
    actAs: [partyId],
    synchronizerId: 'sync',
    disclosedContracts: [registry],
    commands: [
      {
        ExerciseCommand: {
          templateId: 'test-grant',
          contractId: 'grant',
          choice: 'TestTokenGrant_Claim',
          choiceArgument: {},
        },
      },
    ],
  });
  await clickButton('Check claim receipt');
  await screen.findByText(/Claim confirmed.*10 BASE/);
  expect(receipt).toHaveBeenCalledTimes(2);
  expect(approveTransaction).toHaveBeenCalledOnce();
});
