import { ExtensionAdapter } from '@canton-network/dapp-sdk';
import { act, fireEvent, render, screen, waitFor, within, type RenderResult } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { WalletConnection, WalletPicker } from '../features/onboarding/WalletPicker';
import { createCipConnection, discoverCipWallets } from '../wallet/cip';
import { createMetaMaskWallet } from '../wallet/metamask';
import type { Candidate, CantonWallet, CipConnection, CipSnapshot, Wallet } from '../wallet/types';
import { WalletConnectionProvider } from './walletConnection';

vi.mock('../wallet/metamask', () => ({ createMetaMaskWallet: vi.fn() }));
vi.mock('../wallet/cip', () => ({
  createCipConnection: vi.fn(),
  discoverCipWallets: vi.fn(),
}));

const candidate: Candidate = {
  id: 'browser:ext:test-wallet',
  name: 'Test CIP wallet',
  adapter: new ExtensionAdapter({ providerId: 'browser:ext:test-wallet', name: 'Test CIP wallet' }),
};

const account: Wallet = {
  primary: true,
  partyId: 'alice::1220alice',
  status: 'allocated',
  hint: 'Alice',
  publicKey: 'public-key-alice',
  namespace: '1220alice',
  networkId: 'canton:localnet',
  signingProviderId: 'test-signer',
};
const snapshot: CipSnapshot = { accounts: [account], networkId: account.networkId };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

function cipWallet(initial = snapshot) {
  const listeners = new Set<() => void>();
  const unsubscribe = vi.fn(() => { listeners.clear(); });
  const connection = {
    providerId: candidate.id,
    name: candidate.name,
    get client(): CipConnection['client'] {
      throw new Error('The picker must not submit wallet commands');
    },
    connect: vi.fn<() => Promise<CipSnapshot>>().mockResolvedValue(initial),
    snapshot: vi.fn<() => Promise<CipSnapshot>>().mockResolvedValue(initial),
    subscribe: vi.fn((listener: () => void) => {
      listeners.add(listener);
      return unsubscribe;
    }),
    disconnect: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } satisfies CipConnection;
  vi.mocked(createCipConnection).mockReturnValue(connection);
  return {
    connection,
    unsubscribe,
    emitChange: () => { for (const listener of [...listeners]) listener(); },
  };
}

function snapWallet() {
  return {
    status: vi.fn<CantonWallet['status']>().mockResolvedValue('missing'),
    connect: vi.fn<CantonWallet['connect']>().mockResolvedValue(undefined),
    subscribe: vi.fn<CantonWallet['subscribe']>().mockResolvedValue(vi.fn()),
    publicKey: vi.fn<CantonWallet['publicKey']>(),
    signTopology: vi.fn<CantonWallet['signTopology']>(),
  } satisfies CantonWallet;
}

let snap: ReturnType<typeof snapWallet>;

function workspace(identity: string | null = 'issuer|alice') {
  return <WalletConnectionProvider identity={identity}><WalletConnection /><WalletPicker /></WalletConnectionProvider>;
}

async function openPicker() {
  const trigger = screen.getByRole('button', { name: 'Connect wallet' });
  trigger.focus();
  fireEvent.click(trigger);
  return screen.findByRole('dialog');
}

async function chooseCip() {
  const dialog = await openPicker();
  fireEvent.click(await within(dialog).findByRole('button', { name: candidate.name }));
}

async function connectAlice() {
  const wallet = cipWallet();
  const page = render(workspace());
  await chooseCip();
  await screen.findByText(account.partyId);
  return { ...wallet, page };
}

beforeEach(() => {
  vi.resetAllMocks();
  snap = snapWallet();
  vi.mocked(createMetaMaskWallet).mockReturnValue(snap);
  vi.mocked(discoverCipWallets).mockResolvedValue([candidate]);
});

it('connects the real widget with one CIP prompt and restores focus after repeated clicks', async () => {
  const pending = deferred<CipSnapshot>();
  const { connection } = cipWallet();
  connection.connect.mockReturnValue(pending.promise);
  render(workspace());
  const trigger = screen.getByRole('button', { name: 'Connect wallet' });
  trigger.focus();
  act(() => {
    fireEvent.click(trigger);
    fireEvent.click(trigger);
  });
  expect(await screen.findAllByRole('dialog')).toHaveLength(1);
  const button = await screen.findByRole('button', { name: candidate.name });
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getAllByRole('button', { name: /^(?!Cancel$|Close$).+/ }).map((option) => option.textContent))
    .toEqual(['MetaMask + Canton Snap', candidate.name]);
  act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  await waitFor(() => { expect(connection.connect).toHaveBeenCalledOnce(); });
  expect(snap.connect).not.toHaveBeenCalled();
  await act(async () => { pending.resolve(snapshot); await pending.promise; });
  await screen.findByText(account.partyId);
  expect(screen.getByText(account.networkId)).toBeDefined();
  const disconnect = screen.getByRole('button', { name: 'Disconnect wallet' });
  expect(disconnect).toBe(trigger);
  await waitFor(() => { expect(document.activeElement).toBe(disconnect); });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('traps keyboard focus in the real dialog and restores it on Escape', async () => {
  render(workspace());
  const trigger = screen.getByRole('button', { name: 'Connect wallet' });
  const dialog = await openPicker();
  await within(dialog).findByRole('button', { name: candidate.name });
  await waitFor(() => { expect(dialog.contains(document.activeElement)).toBe(true); });
  const controls = dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href]');
  const first = controls[0];
  const last = controls[controls.length - 1];
  if (!first || !last) throw new Error('The wallet dialog has no keyboard controls');
  first.focus();
  fireEvent.keyDown(first, { key: 'Tab', code: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(last);
  fireEvent.keyDown(last, { key: 'Tab', code: 'Tab' });
  expect(document.activeElement).toBe(first);
  fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' });
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  await waitFor(() => { expect(document.activeElement).toBe(trigger); });
  expect(createCipConnection).not.toHaveBeenCalled();
  expect(snap.connect).not.toHaveBeenCalled();
});

it('invalidates the connected Snap when its account or network changes', async () => {
  const unsubscribe = vi.fn();
  snap.status.mockResolvedValue('connected');
  snap.subscribe.mockResolvedValue(unsubscribe);
  render(workspace());
  const dialog = await openPicker();
  fireEvent.click(within(dialog).getByRole('button', { name: 'MetaMask + Canton Snap' }));
  await screen.findByText('MetaMask + Canton Snap connected.');
  const listener = snap.subscribe.mock.calls[0]?.[0];
  if (!listener) throw new Error('The Snap connection did not subscribe to changes');
  act(listener);
  expect(screen.queryByText('MetaMask + Canton Snap connected.')).toBeNull();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('shows missing-Snap guidance only after choosing Snap and still connects a CIP wallet', async () => {
  const { connection } = cipWallet();
  snap.connect.mockRejectedValue(new Error('MetaMask Flask was not found. Install it, then reload this page.'));
  render(workspace());
  const dialog = await openPicker();
  expect(screen.queryByText(/MetaMask Flask was not found/)).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: 'MetaMask + Canton Snap' }));
  await screen.findByText(/MetaMask Flask was not found/);
  fireEvent.click(await within(dialog).findByRole('button', { name: candidate.name }));
  await screen.findByText(account.partyId);
  expect(connection.connect).toHaveBeenCalledOnce();
});

it.each<[string, (page: RenderResult) => void]>([
  ['cancellation', () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); }],
  ['a login change', (page) => { page.rerender(workspace('issuer|bob')); }],
])('keeps the pending RPC exclusive after %s and discards its late success', async (_, invalidate) => {
  const pending = deferred<CipSnapshot>();
  const { connection } = cipWallet();
  connection.connect.mockReturnValueOnce(pending.promise);
  const page = render(workspace());
  await chooseCip();
  await waitFor(() => { expect(connection.connect).toHaveBeenCalledOnce(); });
  invalidate(page);
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  fireEvent.click(screen.getByRole('button', { name: 'Connect wallet' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(connection.connect).toHaveBeenCalledOnce();
  expect(connection.disconnect).not.toHaveBeenCalled();
  await act(async () => { pending.resolve(snapshot); await pending.promise; });
  await waitFor(() => { expect(connection.disconnect).toHaveBeenCalled(); });
  expect(screen.queryByText(account.partyId)).toBeNull();
  await chooseCip();
  await screen.findByText(account.partyId);
  expect(connection.connect).toHaveBeenCalledTimes(2);
});

it('does not show an old disconnect failure to a different logged-in user', async () => {
  const pending = deferred<undefined>();
  const { connection, page } = await connectAlice();
  connection.disconnect.mockReturnValue(pending.promise);
  page.rerender(workspace('issuer|bob'));
  await waitFor(() => { expect(connection.disconnect).toHaveBeenCalledOnce(); });
  expect(screen.queryByText(account.partyId)).toBeNull();
  await act(async () => {
    pending.reject(new Error('The old provider could not disconnect'));
    await pending.promise.catch(() => {});
  });
  expect(screen.queryByText('The old provider could not disconnect')).toBeNull();
});

it('requires an explicit choice when the CIP wallet returns multiple accounts', async () => {
  const bob: Wallet = { ...account, partyId: 'bob::1220bob', hint: 'Bob', primary: false };
  cipWallet({ accounts: [account, bob], networkId: account.networkId });
  render(workspace());
  await chooseCip();
  const choice = await screen.findByRole('button', { name: new RegExp(bob.partyId) });
  expect(screen.getByText(`Network: ${account.networkId}`)).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Disconnect wallet' })).toBeNull();
  fireEvent.click(choice);
  // The connected session shows the chosen identity directly, not behind a disclosure.
  const party = await screen.findByText(bob.partyId);
  const network = screen.getByText(account.networkId);
  expect(party.closest('details')).toBeNull();
  expect(network.closest('details')).toBeNull();
  expect(screen.getByText('Party')).toBeDefined();
});

it('invalidates the account and removes listeners when the provider reports a change', async () => {
  const { connection, unsubscribe, emitChange } = await connectAlice();
  act(emitChange);
  expect(screen.queryByText(account.partyId)).toBeNull();
  await screen.findByText('The wallet account or network changed. Connect again.');
  expect(unsubscribe).toHaveBeenCalledOnce();
  await waitFor(() => { expect(connection.disconnect).toHaveBeenCalledOnce(); });
});

it('discards account selection if the provider changes while its snapshot is still pending', async () => {
  const pending = deferred<CipSnapshot>();
  const { connection, unsubscribe, emitChange } = cipWallet();
  connection.snapshot.mockReturnValue(pending.promise);
  render(workspace());
  await chooseCip();
  await waitFor(() => { expect(connection.snapshot).toHaveBeenCalledOnce(); });
  expect(screen.getByRole('dialog')).toBeDefined();
  act(emitChange);
  expect(unsubscribe).toHaveBeenCalledOnce();
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  await act(async () => { pending.resolve(snapshot); await pending.promise; });
  await waitFor(() => { expect(connection.disconnect).toHaveBeenCalledOnce(); });
  expect(screen.queryByText(account.partyId)).toBeNull();
});

it('disposes the old connection before reconnecting and ignores its late events', async () => {
  const first = await connectAlice();
  fireEvent.click(screen.getByRole('button', { name: 'Disconnect wallet' }));
  const bob: Wallet = { ...account, partyId: 'bob::1220bob', hint: 'Bob' };
  const second = cipWallet({ accounts: [bob], networkId: bob.networkId });
  await chooseCip();
  await screen.findByText(bob.partyId);
  expect(first.unsubscribe).toHaveBeenCalledOnce();
  expect(first.connection.disconnect).toHaveBeenCalledOnce();
  act(first.emitChange);
  expect(screen.getByText(bob.partyId)).toBeDefined();
  expect(second.connection.disconnect).not.toHaveBeenCalled();
});

it('removes listeners and disconnects a connected wallet when the provider unmounts', async () => {
  const { connection, unsubscribe, page } = await connectAlice();
  page.unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
  await waitFor(() => { expect(connection.disconnect).toHaveBeenCalledOnce(); });
});
