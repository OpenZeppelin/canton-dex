import { createWalletConnection, type CantonWallet } from '@canton-dex/client/wallets';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { expect, it, vi } from 'vitest';
import { PartySetup } from '../features/onboarding/PartySetup';
import { clickButton, clientForTest, onboardingIn } from '../test/onboarding';
import { WalletConnectionProvider } from './walletConnection';

it('discards a previous login’s pending wallet prompt and allows retry and disconnect from the wizard', async () => {
  const prompt = Promise.withResolvers<undefined>();
  const unsubscribe = vi.fn();
  const wallet = {
    connect: vi
      .fn<CantonWallet['connect']>()
      .mockReturnValueOnce(prompt.promise)
      .mockRejectedValueOnce(new Error('MetaMask is locked.'))
      .mockResolvedValue(undefined),
    subscribe: vi.fn<CantonWallet['subscribe']>().mockResolvedValue(unsubscribe),
    status: vi.fn<CantonWallet['status']>().mockResolvedValue('connected'),
    publicKey: vi.fn<CantonWallet['publicKey']>(),
    signClaim: vi.fn<CantonWallet['signClaim']>(),
    signTopology: vi.fn<CantonWallet['signTopology']>(),
  };
  const connection = createWalletConnection('alice', () => wallet);
  const client = clientForTest();
  const approved = onboardingIn('AWAITING_PARTY');
  const onChanged = vi.fn();
  const workspace = (identity: string | null) => (
    <StrictMode>
      <WalletConnectionProvider identity={identity} connection={connection}>
        {identity && (
          <PartySetup
            key={identity}
            client={client}
            request={{ ...approved, accountId: identity }}
            onChanged={onChanged}
          />
        )}
      </WalletConnectionProvider>
    </StrictMode>
  );
  const page = render(workspace('alice'));
  const connectLabel = 'Connect MetaMask + Canton Snap';
  await clickButton('Create a new party');
  const button = screen.getByRole('button', { name: connectLabel });
  button.focus();
  act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  await waitFor(() => {
    expect(wallet.connect).toHaveBeenCalledOnce();
  });
  expect(document.activeElement).toBe(button);
  expect(button.getAttribute('aria-disabled')).toBe('true');
  expect(screen.getByText('Continue in your wallet to connect.')).toBeDefined();
  page.rerender(workspace('bob'));
  await clickButton('Create a new party');
  await act(async () => {
    prompt.resolve(undefined);
    await prompt.promise;
  });
  expect(wallet.subscribe).not.toHaveBeenCalled();
  await clickButton(connectLabel);
  await screen.findByText('MetaMask is locked.');
  await clickButton(connectLabel);
  await clickButton('Disconnect MetaMask');
  expect(unsubscribe).toHaveBeenCalledOnce();
  await clickButton(connectLabel);
  await screen.findByRole('button', { name: 'Disconnect MetaMask' });
  const beforeLogout = connection.getSnapshot().session;
  page.rerender(workspace(null));
  expect(beforeLogout?.isCurrent()).toBe(false);
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  page.rerender(workspace('alice'));
  await clickButton(connectLabel);
  await screen.findByRole('button', { name: 'Disconnect MetaMask' });
  page.unmount();
  expect(connection.getSnapshot().session).toBeNull();
  expect(unsubscribe).toHaveBeenCalledTimes(3);
});
