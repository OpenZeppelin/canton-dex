import { createWalletConnection, type CantonWallet } from '@canton-dex/client/wallets';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { expect, it, vi } from 'vitest';
import { MetaMaskConnection, WalletConnectionProvider } from './walletConnection';

it('connects directly, discards a previous login’s pending prompt and allows retry and disconnect', async () => {
  let finishPrompt!: () => void;
  const pending = new Promise<void>((resolve) => {
    finishPrompt = resolve;
  });
  const unsubscribe = vi.fn();
  const wallet = {
    connect: vi
      .fn<CantonWallet['connect']>()
      .mockReturnValueOnce(pending)
      .mockRejectedValueOnce(new Error('MetaMask is locked.'))
      .mockResolvedValue(undefined),
    subscribe: vi.fn<CantonWallet['subscribe']>().mockResolvedValue(unsubscribe),
    status: vi.fn<CantonWallet['status']>().mockResolvedValue('connected'),
    publicKey: vi.fn<CantonWallet['publicKey']>(),
    signClaim: vi.fn<CantonWallet['signClaim']>(),
    signTopology: vi.fn<CantonWallet['signTopology']>(),
  };
  const connection = createWalletConnection('alice', () => wallet);
  const workspace = (identity: string | null) => (
    <StrictMode>
      <WalletConnectionProvider identity={identity} connection={connection}>
        <MetaMaskConnection />
      </WalletConnectionProvider>
    </StrictMode>
  );
  const page = render(workspace('alice'));
  const connect = () => fireEvent.click(screen.getByRole('button', { name: 'Connect MetaMask' }));
  const button = screen.getByRole('button', { name: 'Connect MetaMask' });
  button.focus();
  act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  await waitFor(() => {
    expect(wallet.connect).toHaveBeenCalledOnce();
  });
  expect(document.activeElement).toBe(button);
  page.rerender(workspace('bob'));
  expect(
    screen.getByRole('button', { name: 'Finish or dismiss the prompt in MetaMask' }).getAttribute('aria-disabled'),
  ).toBe('true');
  await act(async () => {
    finishPrompt();
    await pending;
  });
  expect(wallet.subscribe).not.toHaveBeenCalled();
  connect();
  await screen.findByText('MetaMask is locked.');
  connect();
  fireEvent.click(await screen.findByRole('button', { name: 'Disconnect MetaMask' }));
  expect(unsubscribe).toHaveBeenCalledOnce();
  connect();
  await screen.findByRole('button', { name: 'Disconnect MetaMask' });
  const beforeLogout = connection.getSnapshot().session;
  page.rerender(workspace(null));
  expect(beforeLogout?.isCurrent()).toBe(false);
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  page.rerender(workspace('alice'));
  connect();
  await screen.findByRole('button', { name: 'Disconnect MetaMask' });
  page.unmount();
  expect(connection.getSnapshot().session).toBeNull();
  expect(unsubscribe).toHaveBeenCalledTimes(3);
});
