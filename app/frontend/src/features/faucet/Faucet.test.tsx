import type { SnapWallet } from '@canton-dex/client/wallets';
import { act, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { listActivityIds } from '../../app/activityReferences';
import { NavbarWallet, WalletConnectionProvider } from '../../app/walletConnection';
import { createBalanceForTest, createPoolForTest } from '../../test/client';
import { clickButton, clientForTest, createOnboardingIn, signer } from '../../test/onboarding';
import {
  createSnapWalletForTest,
  createCip103WalletForTest,
  createUserRejection,
  createWalletConnectionForTest,
} from '../../test/wallets';
import { Faucet } from './Faucet';

const amounts = [{ instrumentId: 'BASE', amount: '10' }];

it.each([
  [
    'recovers the signed claim from its receipt',
    () => Promise.resolve({ grantId: 'grant', amounts }),
    /Claim confirmed.*10 BASE/,
  ],
  [
    'keeps its error when the receipt check fails too',
    () => Promise.reject(new Error('Receipt unavailable')),
    'Lost response',
  ],
])('%s when the submission response is lost', async (_case, loadReceipt, shown) => {
  const client = clientForTest();
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(createOnboardingIn('COMPLETED'));
  const instrument = { instrumentId: 'BASE', decimals: 6, defaultAmount: '10', maxAmount: '20' };
  const prepared = {
    grantId: 'grant',
    amounts,
    preparedTransaction: 'prepared-transaction',
    hash: 'hash',
    expiresAt: new Date(Date.now() + 45000).toISOString(),
  };
  vi.spyOn(client.faucet, 'listInstruments').mockResolvedValue([instrument]);
  vi.spyOn(client.faucet, 'listBalances').mockResolvedValue([]);
  const prepare = vi.spyOn(client.faucet, 'prepareSnapClaim').mockResolvedValue(prepared);
  const submit = vi.spyOn(client.faucet, 'submitSnapClaim').mockRejectedValue(new Error('Lost response'));
  const findClaim = vi.spyOn(client.faucet, 'findClaim').mockImplementation(loadReceipt);
  const signClaim = vi
    .fn<SnapWallet['signClaim']>()
    .mockResolvedValue({ signature: 'signed', fingerprint: signer.fingerprint });
  const wallet = createSnapWalletForTest({ signClaim });
  const connection = createWalletConnectionForTest('trader');
  connection.connectSnap.mockImplementation(() => {
    connection.setSnapshot({ snapSession: { wallet, isCurrent: () => true } });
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
  await screen.findByText(shown);
  // The wallet receives the prepared transaction, so it can check the claim before it signs.
  expect(signClaim).toHaveBeenCalledExactlyOnceWith(prepared, expect.any(String), 0);
  expect(submit).toHaveBeenCalledExactlyOnceWith({ grantId: 'grant', signature: 'signed' });
  expect(findClaim).toHaveBeenCalledExactlyOnceWith('grant');
});

const claimOutcomes = ['recorded', 'rejected', 'rejected after reconnecting'] as const;
it.each(claimOutcomes)('resolves a wallet claim %s after the approval returns', async (outcome) => {
  const client = clientForTest();
  const partyId = 'trader::funded';
  const account = { ...createOnboardingIn('COMPLETED'), party: null, verifiedPartyId: partyId };
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(account);
  vi.spyOn(client.faucet, 'listBalances').mockResolvedValue([]);
  vi.spyOn(client.faucet, 'listInstruments').mockResolvedValue([
    { instrumentId: 'BASE', decimals: 6, defaultAmount: '10', maxAmount: '20' },
  ]);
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
  vi.spyOn(client.faucet, 'prepareCip103Grant').mockResolvedValue(grant);
  const findClaim = vi
    .spyOn(client.faucet, 'findClaim')
    .mockResolvedValueOnce(null)
    .mockResolvedValue({ grantId: grant.grantId, amounts });
  const cip103Wallet = createCip103WalletForTest({
    listAccounts: () => Promise.resolve([{ partyId, disabled: false, primary: true }]),
  });
  const { approveTransaction } = cip103Wallet;
  const connection = createWalletConnectionForTest('trader');
  connection.setSnapshot({ cip103Wallet });
  render(
    <WalletConnectionProvider identity="trader" connection={connection}>
      <Faucet client={client} onClaimActive={vi.fn()} />
    </WalletConnectionProvider>,
  );
  await screen.findByLabelText('BASE');
  await clickButton('Prepare claim');
  await clickButton('Approve in wallet');
  await screen.findByText(/Canton has not recorded the claim/);
  expect(approveTransaction).toHaveBeenCalledExactlyOnceWith(
    {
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
    },
    expect.any(Function),
  );
  expect(listActivityIds('trader', 'claim')).toEqual(['id']);
  if (outcome !== 'recorded') {
    if (outcome === 'rejected') act(() => approveTransaction.mock.calls[0]?.[1]?.(createUserRejection()));
    else {
      const reconnected = createCip103WalletForTest();
      act(() => {
        connection.setSnapshot({ cip103Wallet: reconnected });
      });
      expect(reconnected.watchRejection).toHaveBeenCalledWith(grant.grantId, expect.any(Function));
      act(() => reconnected.watchRejection.mock.lastCall?.[1]());
    }
    expect(listActivityIds('trader', 'claim')).toEqual([]);
    expect((await screen.findByRole<HTMLButtonElement>('button', { name: 'Approve in wallet' })).disabled).toBe(false);
    return;
  }
  await clickButton('Check claim receipt');
  await screen.findByText(/Claim confirmed.*10 BASE/);
  expect(findClaim).toHaveBeenCalledTimes(2);
  expect(approveTransaction).toHaveBeenCalledOnce();
});

it('lists balances beside the claim form with grouped figures, other tokens first and LP tokens by pool', async () => {
  const client = clientForTest();
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(createOnboardingIn('COMPLETED'));
  vi.spyOn(client.faucet, 'listInstruments').mockResolvedValue([]);
  const pool = createPoolForTest('dex-local-1:dCBTC-cUSDC', 'dCBTC');
  client.pools.listPools.mockResolvedValue([pool]);
  vi.spyOn(client.faucet, 'listBalances').mockResolvedValue([
    { ...createBalanceForTest(pool.lpSymbol, '1250.5'), locked: '2' },
    createBalanceForTest('cUSDC', '100000'),
  ]);
  render(
    <WalletConnectionProvider identity="trader" connection={createWalletConnectionForTest('trader')}>
      <Faucet client={client} onClaimActive={vi.fn()} />
    </WalletConnectionProvider>,
  );
  const table = within(await screen.findByRole('table', { name: 'Balances' }));
  await table.findByText('dCBTC/cUSDC LP');
  expect(table.getAllByRole('row').map(({ textContent }) => textContent)).toEqual([
    'TokenAvailableLocked',
    'cUSDC100,0000',
    'dCBTC/cUSDC LP1,250.52',
  ]);
  expect(table.getByText('dCBTC/cUSDC LP').title).toBe('lp:dex-local-1:dCBTC-cUSDC · dvv');
  expect(screen.getByRole('heading', { level: 1, name: 'Faucet' }).className).toBe('sr-only');
});
