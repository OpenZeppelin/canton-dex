import { createWalletConnection, type CantonWallet } from '@canton-dex/client/wallets';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { expect, it, vi } from 'vitest';
import { MetaMaskConnection, WalletConnectionProvider } from './walletConnection';

it('connects directly, discards a previous login’s pending prompt and allows retry and disconnect', async () => {
  let finishPrompt!: () => void;
  const pending = new Promise<void>((resolve) => { finishPrompt = resolve; });
  const unsubscribe = vi.fn();
  const wallet = {
    connect: vi.fn<CantonWallet['connect']>().mockReturnValueOnce(pending)
      .mockRejectedValueOnce(new Error('MetaMask is locked.')).mockResolvedValue(undefined),
    subscribe: vi.fn<CantonWallet['subscribe']>().mockResolvedValue(unsubscribe),
    status: vi.fn<CantonWallet['status']>().mockResolvedValue('connected'),
    publicKey: vi.fn<CantonWallet['publicKey']>(), signTopology: vi.fn<CantonWallet['signTopology']>(),
  };
  const connection = createWalletConnection('alice', () => wallet);
  const workspace = (identity: string) => (
    <StrictMode>
      <WalletConnectionProvider identity={identity} connection={connection}><MetaMaskConnection /></WalletConnectionProvider>
    </StrictMode>
  );
  const page = render(workspace('alice'));
  const connect = () => fireEvent.click(screen.getByRole('button', { name: 'Connect MetaMask' }));
  connect();
  await waitFor(() => { expect(wallet.connect).toHaveBeenCalledOnce(); });
  page.rerender(workspace('bob'));
  expect(screen.getByRole('button', { name: 'Finish or dismiss the prompt in MetaMask' }).hasAttribute('disabled')).toBe(true);
  await act(async () => { finishPrompt(); await pending; });
  expect(wallet.subscribe).not.toHaveBeenCalled();
  connect();
  await screen.findByText('MetaMask is locked.');
  connect();
  fireEvent.click(await screen.findByRole('button', { name: 'Disconnect MetaMask' }));
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Connect MetaMask' })).toBeDefined();
});
