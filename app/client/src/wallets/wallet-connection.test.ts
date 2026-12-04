import { expect, it, vi } from 'vitest';
import { createFakeSnapWallet, createFakeCip103Wallet } from '../test-support.js';
import { createWalletConnection } from './wallet-connection.js';
import { sessionExpiredMessage, walletChangedMessage } from './cip103-wallet.js';

import type { SnapWallet } from './snap-wallet.js';
import { WalletError } from './wallet-errors.js';

function createFakeWallet(overrides: Partial<SnapWallet> = {}) {
  let onChange: (() => void) | undefined;
  const stop = vi.fn();
  const wallet = createFakeSnapWallet({
    subscribe: vi.fn<SnapWallet['subscribe']>((listener) => {
      onChange = listener;
      return Promise.resolve(stop);
    }),
    ...overrides,
  });
  return { wallet, stop, emitChange: () => onChange?.() };
}

function createDeferred() {
  let resolve!: () => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

it('starts disconnected and connects the trader it was created for', async () => {
  const { wallet } = createFakeWallet();
  const connection = createWalletConnection('trader', () => wallet);
  expect(connection.getSnapshot()).toEqual({
    identity: 'trader',
    cip103Wallet: null,
    connecting: false,
    snapSession: null,
    error: null,
  });
  const connecting = connection.connectSnap();
  expect(connection.getSnapshot()).toMatchObject({ connecting: true, snapSession: null, error: null });
  await connecting;
  const session = connection.getSnapshot().snapSession;
  expect(connection.getSnapshot()).toMatchObject({ connecting: false, error: null });
  expect(session?.wallet).toBe(wallet);
  expect(session?.isCurrent()).toBe(true);
});

it('does not prompt without a signed-in trader', async () => {
  const createWallet = vi.fn(() => createFakeWallet().wallet);
  const connection = createWalletConnection(null, createWallet);
  await connection.connectSnap();
  expect(createWallet).not.toHaveBeenCalled();
  expect(connection.getSnapshot()).toMatchObject({ connecting: false, snapSession: null });
});

it('shares one prompt between repeated connect calls and does nothing once connected', async () => {
  const pending = createDeferred();
  const { wallet } = createFakeWallet({ connect: vi.fn(() => pending.promise) });
  const createWallet = vi.fn(() => wallet);
  const connection = createWalletConnection('trader', createWallet);
  const first = connection.connectSnap();
  const second = connection.connectSnap();
  expect(second).toBe(first);
  pending.resolve();
  await first;
  await connection.connectSnap();
  expect(createWallet).toHaveBeenCalledTimes(1);
  expect(wallet.connect).toHaveBeenCalledTimes(1);
});

it('notifies subscribers of each change until they unsubscribe', async () => {
  const connection = createWalletConnection('trader', () => createFakeWallet().wallet);
  const listener = vi.fn();
  const unsubscribe = connection.subscribe(listener);
  await connection.connectSnap();
  expect(listener).toHaveBeenCalled();
  const calls = listener.mock.calls.length;
  unsubscribe();
  connection.disconnect();
  expect(listener).toHaveBeenCalledTimes(calls);
});

it.each([
  [
    'a WalletError',
    new WalletError('rejected', 'You dismissed the MetaMask prompt.'),
    'You dismissed the MetaMask prompt.',
  ],
  ['another error', new Error('Extension crashed'), 'Extension crashed'],
  ['a value that is not an error', 'boom', 'Could not connect MetaMask. Try again.'],
])('reports %s from a failed connection and lets the trader retry', async (_name, cause, message) => {
  const failing = createFakeWallet({ connect: vi.fn().mockRejectedValue(cause) });
  const working = createFakeWallet();
  const createWallet = vi.fn().mockReturnValueOnce(failing.wallet).mockReturnValueOnce(working.wallet);
  const connection = createWalletConnection('trader', createWallet);
  await connection.connectSnap();
  expect(connection.getSnapshot()).toMatchObject({ connecting: false, snapSession: null });
  expect(connection.getSnapshot().error?.message).toBe(message);
  await connection.connectSnap();
  expect(connection.getSnapshot()).toMatchObject({ error: null });
  expect(connection.getSnapshot().snapSession?.wallet).toBe(working.wallet);
});

it('refuses a wallet whose Snap is not connected after the prompt', async () => {
  const { wallet, stop } = createFakeWallet({
    loadStatus: vi.fn<SnapWallet['loadStatus']>().mockResolvedValue('disconnected'),
  });
  const connection = createWalletConnection('trader', () => wallet);
  await connection.connectSnap();
  expect(connection.getSnapshot().snapSession).toBeNull();
  expect(connection.getSnapshot().error).toMatchObject({ kind: 'snap' });
  expect(stop).toHaveBeenCalledTimes(1);
});

it('drops the session and its listeners when the wallet account or network changes', async () => {
  const { wallet, stop, emitChange } = createFakeWallet();
  const connection = createWalletConnection('trader', () => wallet);
  await connection.connectSnap();
  const session = connection.getSnapshot().snapSession;
  emitChange();
  expect(session?.isCurrent()).toBe(false);
  expect(connection.getSnapshot()).toMatchObject({ snapSession: null, identity: 'trader' });
  expect(connection.getSnapshot().error).toMatchObject({ kind: 'snap' });
  expect(stop).toHaveBeenCalledTimes(1);
  // An event from the dropped session changes nothing more.
  const snapshot = connection.getSnapshot();
  emitChange();
  expect(connection.getSnapshot()).toBe(snapshot);
});

it('keeps a handed-over Canton wallet through account refreshes and drops it only when it disconnects', () => {
  const connection = createWalletConnection('trader');
  const wallet = createFakeCip103Wallet();
  connection.adoptCip103Wallet(wallet);

  // The Gateway reports an account refresh whenever the venue window regains focus.
  wallet.notify.changed();
  expect(connection.getSnapshot()).toMatchObject({ cip103Wallet: wallet, error: null });
  expect(wallet.dispose).not.toHaveBeenCalled();

  wallet.notify.disconnected(sessionExpiredMessage);
  expect(connection.getSnapshot().cip103Wallet).toBeNull();
  expect(connection.getSnapshot().error?.message).toBe(sessionExpiredMessage);
  expect(wallet.dispose).toHaveBeenCalledOnce();
});

it('explains a disconnection for which the Canton wallet gives no reason', () => {
  const connection = createWalletConnection('trader');
  const wallet = createFakeCip103Wallet();
  connection.adoptCip103Wallet(wallet);
  wallet.notify.disconnected();
  expect(connection.getSnapshot()).toMatchObject({ cip103Wallet: null, error: new Error(walletChangedMessage) });
});

it('disconnects locally without an error and can connect again', async () => {
  const { wallet, stop } = createFakeWallet();
  const connection = createWalletConnection('trader', () => wallet);
  await connection.connectSnap();
  const session = connection.getSnapshot().snapSession;
  connection.disconnect();
  expect(session?.isCurrent()).toBe(false);
  expect(connection.getSnapshot()).toMatchObject({ identity: 'trader', snapSession: null, error: null });
  expect(stop).toHaveBeenCalledTimes(1);
  await connection.connectSnap();
  expect(connection.getSnapshot().snapSession).not.toBeNull();
});

it.each([
  ['the wallet connection', 'connect'],
  ['the event subscription', 'subscribe'],
  ['the status check', 'status'],
] as const)('discards a prompt answered after the trader changed during %s', async (_name, stage) => {
  const pending = createDeferred();
  const stop = vi.fn();
  const { wallet } = createFakeWallet({
    connect: vi.fn(() => (stage === 'connect' ? pending.promise : Promise.resolve())),
    subscribe: vi.fn(async () => {
      if (stage === 'subscribe') await pending.promise;
      return stop;
    }),
    loadStatus: vi.fn(async () => {
      if (stage === 'status') await pending.promise;
      return 'connected' as const;
    }),
  });
  const connection = createWalletConnection('first-trader', () => wallet);
  const connecting = connection.connectSnap();
  await Promise.resolve();
  await Promise.resolve();
  connection.setIdentity('second-trader');
  pending.resolve();
  await connecting;
  expect(connection.getSnapshot()).toEqual({
    identity: 'second-trader',
    cip103Wallet: null,
    connecting: false,
    snapSession: null,
    error: null,
  });
  // A listener registered for the previous trader is removed, whichever side removes it.
  if (stage !== 'connect') expect(stop).toHaveBeenCalledTimes(1);
});

it.each(['disconnect', 'switch trader'] as const)(
  'can reconnect before the discarded prompt settles after %s',
  async (action) => {
    const oldPrompt = createDeferred();
    const newPrompt = createDeferred();
    const oldWallet = createFakeWallet({ connect: () => oldPrompt.promise });
    const newWallet = createFakeWallet({ connect: () => newPrompt.promise });
    const createWallet = vi.fn().mockReturnValueOnce(oldWallet.wallet).mockReturnValueOnce(newWallet.wallet);
    const connection = createWalletConnection('first', createWallet);
    const first = connection.connectSnap();
    await Promise.resolve();
    if (action === 'disconnect') connection.disconnect();
    else connection.setIdentity('second');
    expect(connection.getSnapshot().connecting).toBe(false);
    const second = connection.connectSnap();
    expect(second).not.toBe(first);
    oldPrompt.reject(new Error('Late failure'));
    await first;
    expect(connection.getSnapshot()).toMatchObject({ connecting: true, error: null, snapSession: null });
    expect(connection.connectSnap()).toBe(second);
    newPrompt.resolve();
    await second;
    expect(connection.getSnapshot().snapSession?.wallet).toBe(newWallet.wallet);
  },
);

it('keeps the session when the same identity is set again', async () => {
  const connection = createWalletConnection('trader', () => createFakeWallet().wallet);
  await connection.connectSnap();
  const snapshot = connection.getSnapshot();
  connection.setIdentity('trader');
  expect(connection.getSnapshot()).toBe(snapshot);
});

it('clears the session, the identity and every subscriber on dispose', async () => {
  const { wallet, stop } = createFakeWallet();
  const connection = createWalletConnection('trader', () => wallet);
  await connection.connectSnap();
  const listener = vi.fn();
  connection.subscribe(listener);
  connection.dispose();
  expect(stop).toHaveBeenCalledTimes(1);
  expect(connection.getSnapshot()).toMatchObject({ identity: null, snapSession: null });
  listener.mockClear();
  connection.setIdentity('trader');
  expect(listener).not.toHaveBeenCalled();
});
