import { ApprovalFailure, type SnapWallet } from '@canton-dex/client/wallets';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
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

async function prepareWalletClaim() {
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
  return { client, grant, connection, approveTransaction, findClaim };
}

it('allows approval of the same grant after the wallet refused to prepare it', async () => {
  const { client, approveTransaction, findClaim } = await prepareWalletClaim();
  approveTransaction.mockRejectedValueOnce(new ApprovalFailure('not-submitted', 'Session expired'));
  await clickButton('Approve in wallet');
  await screen.findByText('Session expired');
  expect(findClaim).not.toHaveBeenCalled();
  expect(listActivityIds('trader', 'claim')).toEqual([]);
  await clickButton('Approve in wallet');
  await screen.findByText(/Waiting for claim confirmation/);
  expect(client.faucet.prepareCip103Grant).toHaveBeenCalledOnce();
  expect(approveTransaction.mock.calls.map(([tx]) => tx.commandId)).toEqual(['id', 'id']);
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['immediately', 'after closing', 'after reconnecting'])(
  'shows a failed approval %s until the receipt arrives',
  async (when) => {
    const { grant, connection, approveTransaction, findClaim } = await prepareWalletClaim();
    const receipt = Promise.withResolvers<typeof grant>();
    findClaim.mockReset().mockReturnValue(receipt.promise);
    const failure = ApprovalFailure.fromTransaction({ code: -32003, message: 'Transaction failed' });
    approveTransaction.mockRejectedValueOnce(when === 'immediately' ? failure : new Error('Wallet window closed.'));
    await clickButton('Approve in wallet');
    await vi.waitFor(() => {
      expect(findClaim).toHaveBeenCalledOnce();
    });
    if (when === 'after closing') act(() => approveTransaction.mock.calls[0]?.[1]?.(failure));
    if (when === 'after reconnecting') {
      const wallet = createCip103WalletForTest();
      act(() => {
        connection.setSnapshot({ cip103Wallet: wallet });
      });
      act(() => wallet.watchRejection.mock.lastCall?.[2]?.(failure));
    }
    await screen.findByText('Transaction failed');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Approve in wallet' }).disabled).toBe(false);
    expect(listActivityIds('trader', 'claim')).toEqual(['id']);
    receipt.resolve(grant);
    await screen.findByText(/Claim confirmed/);
    expect(approveTransaction).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alert')).toBeNull();
  },
);

it('clears a late rejection from activity without disturbing the next claim', async () => {
  const { client, grant, approveTransaction } = await prepareWalletClaim();
  approveTransaction.mockRejectedValueOnce(new Error('Wallet window closed.'));
  await clickButton('Approve in wallet');
  await clickButton('Start another claim');
  client.faucet.prepareCip103Grant.mockResolvedValue({ ...grant, grantId: 'next' });
  await clickButton('Prepare claim');
  const approve = await screen.findByRole<HTMLButtonElement>('button', { name: 'Approve in wallet' });
  act(() => approveTransaction.mock.calls[0]?.[1]?.(createUserRejection()));
  expect(listActivityIds('trader', 'claim')).toEqual([]);
  expect(approve.disabled).toBe(false);
});

it('keeps checking the original claim after a declined retry', async () => {
  const { approveTransaction } = await prepareWalletClaim();
  approveTransaction
    .mockRejectedValueOnce(ApprovalFailure.fromTransaction())
    .mockRejectedValueOnce(createUserRejection());
  await clickButton('Approve in wallet');
  await screen.findByText('The wallet transaction failed.');
  await clickButton('Approve in wallet');
  await screen.findByText(/Claim confirmed/);
  expect(listActivityIds('trader', 'claim')).toEqual(['id']);
  expect(approveTransaction.mock.calls.map(([tx]) => tx.commandId)).toEqual(['id', 'id']);
});

it('reports a receipt lookup error and clears it on a successful check', async () => {
  const { grant, findClaim, approveTransaction } = await prepareWalletClaim();
  findClaim.mockReset().mockRejectedValueOnce(new Error('Receipt unavailable')).mockResolvedValue(grant);
  await clickButton('Approve in wallet');
  await screen.findByText('Receipt unavailable');
  await clickButton('Check claim receipt');
  await screen.findByText(/Claim confirmed/);
  expect(approveTransaction).toHaveBeenCalledOnce();
  expect(screen.queryByRole('alert')).toBeNull();
});

const claimOutcomes = ['recorded', 'recorded after closing', 'rejected', 'rejected after reconnecting'] as const;
it.each(claimOutcomes)('resolves a wallet claim %s', async (outcome) => {
  const { client, grant, connection, approveTransaction, findClaim } = await prepareWalletClaim();
  const { partyId, registry } = grant;
  if (outcome !== 'recorded') approveTransaction.mockRejectedValueOnce(new Error('Wallet window closed.'));
  if (outcome === 'recorded after closing') {
    const approve = await screen.findByRole('button', { name: 'Approve in wallet' });
    client.faucet.listBalances.mockResolvedValue([createBalanceForTest('BASE', '10')]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(approve);
      await act(() => vi.advanceTimersByTimeAsync(0));
      screen.getByText(/Waiting for claim confirmation/);
      expect(screen.queryByText(/Wallet window closed/)).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(findClaim).toHaveBeenCalledOnce();
      act(() => {
        connection.setSnapshot({ cip103Wallet: null });
      });
      await act(() => vi.advanceTimersToNextTimerAsync());
    } finally {
      vi.useRealTimers();
    }
    await screen.findByRole('cell', { name: '10' });
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'BASE' }).disabled).toBe(false);
  } else {
    await clickButton('Approve in wallet');
    await screen.findByText(/Waiting for claim confirmation/);
  }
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
  if (outcome === 'rejected' || outcome === 'rejected after reconnecting') {
    if (outcome === 'rejected') act(() => approveTransaction.mock.calls[0]?.[1]?.(createUserRejection()));
    else {
      const reconnected = createCip103WalletForTest();
      act(() => {
        connection.setSnapshot({ cip103Wallet: reconnected });
      });
      expect(reconnected.watchRejection).toHaveBeenCalledWith(
        grant.grantId,
        expect.any(Function),
        expect.any(Function),
      );
      act(() => reconnected.watchRejection.mock.lastCall?.[1]());
    }
    expect(listActivityIds('trader', 'claim')).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect((await screen.findByRole<HTMLButtonElement>('button', { name: 'Approve in wallet' })).disabled).toBe(false);
    return;
  }
  if (outcome === 'recorded') await clickButton('Check claim receipt');
  await screen.findByText(/Claim confirmed.*10 BASE/);
  expect(findClaim).toHaveBeenCalledTimes(2);
  expect(approveTransaction).toHaveBeenCalledOnce();
});

/** Shows the Faucet of an onboarded trader and finds its balance table. */
async function findBalanceTable(client: ReturnType<typeof clientForTest>) {
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(createOnboardingIn('COMPLETED'));
  vi.spyOn(client.faucet, 'listInstruments').mockResolvedValue([]);
  render(
    <WalletConnectionProvider identity="trader" connection={createWalletConnectionForTest('trader')}>
      <Faucet client={client} onClaimActive={vi.fn()} />
    </WalletConnectionProvider>,
  );
  return within(await screen.findByRole('table', { name: 'Balances' }));
}

/** Each balance row's name, the identity on hover and whether the name shows the LP badge. */
const listBalanceRows = (table: Awaited<ReturnType<typeof findBalanceTable>>) =>
  table
    .getAllByRole('rowheader')
    .map((header) => [header.textContent, header.title, within(header).queryByText('LP') !== null]);

it('lists balances beside the claim form with grouped figures, other tokens first and LP tokens by pool', async () => {
  const client = clientForTest();
  const pool = createPoolForTest('dex-local-1:dCBTC-cUSDC', 'dCBTC');
  client.pools.listPools.mockResolvedValue([pool]);
  client.faucet.listBalances.mockResolvedValue([
    { ...createBalanceForTest(pool.lpSymbol, '1250.5'), locked: '2' },
    { ...createBalanceForTest('dCBTC/cUSDC LP', '7'), admin: 'other' },
    createBalanceForTest('cUSDC', '100000'),
  ]);
  const table = await findBalanceTable(client);
  await table.findByRole('rowheader', { name: 'dCBTC/cUSDC LP token' });
  expect(table.getAllByRole('row').map(({ textContent }) => textContent)).toEqual([
    'TokenAvailableLocked',
    'cUSDC100,0000',
    'dCBTC/cUSDC LP70',
    'dCBTC/cUSDC LP token1,250.52',
  ]);
  expect(listBalanceRows(table)).toEqual([
    ['cUSDC', 'cUSDC · dvv', false],
    ['dCBTC/cUSDC LP', 'dCBTC/cUSDC LP · other', false],
    ['dCBTC/cUSDC LP token', 'lp:dex-local-1:dCBTC-cUSDC · dvv', true],
  ]);
  expect(screen.getByRole('heading', { level: 1, name: 'Faucet' }).className).toBe('sr-only');
});

it('keeps the instrument ID, with no LP badge, of an LP token that more than one pool lists', async () => {
  const client = clientForTest();
  const pool = createPoolForTest('dex-local-1:dCBTC-cUSDC', 'dCBTC');
  const alias = { ...createPoolForTest('dex-local-9:dCBTC-cUSDC', 'dCBTC'), lpSymbol: pool.lpSymbol };
  const gold = createPoolForTest('dex-local-2:deXAU-cUSDC', 'deXAU');
  client.pools.listPools.mockResolvedValue([pool, alias, gold]);
  client.faucet.listBalances.mockResolvedValue([
    createBalanceForTest(pool.lpSymbol, '3'),
    createBalanceForTest(gold.lpSymbol, '4'),
  ]);
  const table = await findBalanceTable(client);
  await table.findByRole('rowheader', { name: 'deXAU/cUSDC LP token' });
  expect(listBalanceRows(table)).toEqual([
    ['deXAU/cUSDC LP token', 'lp:dex-local-2:deXAU-cUSDC · dvv', true],
    ['lp:dex-local-1:dCBTC-cUSDC', 'lp:dex-local-1:dCBTC-cUSDC · dvv', false],
  ]);
});

it('drops the pool name and LP badge of an LP token when a refresh of the pools fails', async () => {
  const client = clientForTest();
  const pool = createPoolForTest('dex-local-1:dCBTC-cUSDC', 'dCBTC');
  client.pools.listPools.mockResolvedValueOnce([pool]).mockRejectedValue(new Error('Pools unavailable'));
  client.faucet.listBalances.mockResolvedValue([createBalanceForTest(pool.lpSymbol, '3')]);
  const table = await findBalanceTable(client);
  await table.findByRole('rowheader', { name: 'dCBTC/cUSDC LP token' });
  await clickButton('Refresh balances');
  await table.findByRole('rowheader', { name: pool.lpSymbol });
  expect(listBalanceRows(table)).toEqual([[pool.lpSymbol, `${pool.lpSymbol} · dvv`, false]]);
});
