import { ExtensionAdapter, type StatusEvent } from '@canton-network/dapp-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { createCipConnection, discoverCipWallets } from './cip';
import type { Wallet } from './types';

const account: Wallet = {
  partyId: 'alice::1220alice', networkId: 'canton:test-network', status: 'allocated', primary: true,
  hint: 'Alice', publicKey: 'public-key-alice', namespace: '1220alice', signingProviderId: 'test-signer',
};
const status: StatusEvent = {
  provider: { id: 'test-wallet', providerType: 'browser' },
  connection: { isConnected: true, isNetworkConnected: true },
  network: { networkId: account.networkId },
};

function extension(accounts = [account], connected = status) {
  const adapter = new ExtensionAdapter({ providerId: 'browser:ext:test', name: 'Test wallet', target: 'test' });
  const provider = adapter.provider();
  vi.spyOn(adapter, 'provider').mockReturnValue(provider);
  const request = vi.spyOn(provider, 'request');
  request.mockResolvedValueOnce(connected.connection).mockResolvedValueOnce(connected).mockResolvedValueOnce(accounts);
  const connection = createCipConnection({ id: adapter.providerId, name: adapter.name, adapter });
  return { adapter, provider, request, connection };
}

afterEach(() => { vi.useRealTimers(); });

it('connects once and only returns allocated accounts on the wallet-reported network', async () => {
  const { connection, request } = extension([
    account,
    { ...account, partyId: 'disabled', disabled: true },
    { ...account, partyId: 'other-network', networkId: 'canton:elsewhere' },
    { ...account, partyId: 'pending', status: 'initialized' },
    { ...account, partyId: 'removed', status: 'removed' },
    { ...account, partyId: '' },
  ]);
  expect(await connection.connect()).toEqual({ accounts: [account], networkId: account.networkId });
  expect(request.mock.calls.map(([request]) => request.method)).toEqual(['connect', 'status', 'listAccounts']);
  request.mockResolvedValueOnce(status).mockResolvedValueOnce([account]);
  await connection.snapshot();
  expect(request.mock.calls.filter(([request]) => request.method === 'connect')).toHaveLength(1);
});

it.each([
  { ...status, connection: { isConnected: false, isNetworkConnected: true } },
  { ...status, connection: { isConnected: true, isNetworkConnected: false } },
  { ...status, network: undefined },
])('rejects a wallet without a connected, identified network: %j', async (response) => {
  const { connection } = extension([account], response);
  await expect(connection.connect()).rejects.toThrow();
});

it('invalidates meaningful account and network changes and unsubscribes', async () => {
  const { connection, provider } = extension();
  await connection.connect();
  const changed = vi.fn();
  const unsubscribe = connection.subscribe(changed);
  provider.emit('statusChanged', status);
  provider.emit('accountsChanged', [{ ...account, hint: 'A different label' }]);
  expect(changed).not.toHaveBeenCalled();
  provider.emit('accountsChanged', [{ ...account, publicKey: 'rotated-key' }]);
  provider.emit('statusChanged', { ...status, network: { networkId: 'canton:other' } });
  provider.emit('statusChanged', { ...status, connection: { isConnected: false, isNetworkConnected: false } });
  provider.emit('accountsChanged', []);
  expect(changed).toHaveBeenCalledTimes(4);
  unsubscribe();
  provider.emit('accountsChanged', []);
  provider.emit('statusChanged', { ...status, network: undefined });
  expect(changed).toHaveBeenCalledTimes(4);
});

it('invalidates malformed notifications without throwing from their emitters', async () => {
  const { connection, provider } = extension();
  await connection.connect();
  const changed = vi.fn();
  const unsubscribe = connection.subscribe(changed);
  for (const [event, payload] of [['accountsChanged', null], ['statusChanged', null], ['statusChanged', {}]] as const) {
    changed.mockClear();
    expect(() => provider.emit(event, payload)).not.toThrow();
    expect(changed).toHaveBeenCalledOnce();
  }
  unsubscribe();
});

it('tears down the adapter even when its disconnect RPC fails', async () => {
  const { connection, adapter, request } = extension();
  await connection.connect();
  const teardown = vi.spyOn(adapter, 'teardown');
  request.mockRejectedValueOnce(new Error('Wallet unavailable'));
  await expect(connection.disconnect()).rejects.toThrow('Wallet unavailable');
  expect(teardown).toHaveBeenCalledOnce();
  expect(request).toHaveBeenLastCalledWith({ method: 'disconnect' });
});

it('discovers available wallets without duplicates or connection prompts', async () => {
  vi.useFakeTimers();
  const detect = vi.spyOn(ExtensionAdapter.prototype, 'detect').mockResolvedValue(false);
  const provider = vi.spyOn(ExtensionAdapter.prototype, 'provider');
  const unavailable = discoverCipWallets();
  await vi.runAllTimersAsync();
  expect(await unavailable).toEqual([]);
  detect.mockResolvedValue(true);
  const announce = () => {
    for (const detail of [{ id: 'one', name: 'One', target: 'target-one' }, { id: 'one', name: 'Duplicate' }, { id: 'two', name: 'Two' }]) {
      window.dispatchEvent(new CustomEvent('canton:announceProvider', { detail }));
    }
  };
  window.addEventListener('canton:requestProvider', announce);
  try {
    const discovered = discoverCipWallets();
    await vi.runAllTimersAsync();
    expect((await discovered).map(({ id, name }) => ({ id, name }))).toEqual([
      { id: 'browser:ext:one', name: 'One' }, { id: 'browser:ext:two', name: 'Two' },
    ]);
    expect(provider).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('canton:requestProvider', announce);
  }
});

