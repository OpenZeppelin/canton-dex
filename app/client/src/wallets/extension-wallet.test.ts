// @vitest-environment jsdom
import { WalletEvent, type SpliceMessage } from '@canton-network/core-types';
import { afterEach, expect, it, vi } from 'vitest';
import { createExtensionWallet } from './extension-wallet.js';
import type { Cip103Wallet } from './cip103-wallet.js';
import { createPing } from '../test-support.js';

const connection = { isConnected: true, isNetworkConnected: true };
const initialStatus = { connection, network: { networkId: 'localnet' }, session: { userId: 'alice' } };
const allocated = { partyId: 'Alice::first', status: 'allocated', primary: true };

function createExtensionBrowser() {
  const browser = Object.assign(new EventTarget(), {
    location: window.location,
    postMessage: vi.fn((message: SpliceMessage) => {
      if (message.type !== WalletEvent.SPLICE_WALLET_REQUEST) return;
      const { method, id } = message.request;
      const results: Record<string, unknown> = {
        connect: connection,
        status: { connection, provider: { id: 'browser:ext:canton-wallet' } },
        listAccounts: [
          allocated,
          { partyId: 'Alice::pending', status: 'pending' },
          { partyId: 'Alice::other', status: 'allocated', networkId: 'other-network' },
        ],
        prepareExecute: null,
      };
      queueMicrotask(() => {
        if (method === 'connect') notify('second', 'statusChanged', initialStatus);
        browser.dispatchEvent(
          new MessageEvent('message', {
            source: window,
            origin: window.location.origin,
            data: {
              type: WalletEvent.SPLICE_WALLET_RESPONSE,
              response: { jsonrpc: '2.0', id, result: results[method] },
            },
          }),
        );
      });
    }),
  });
  vi.stubGlobal('window', browser);
  const notify = (target: string, method: string, params: unknown) => {
    browser.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        origin: window.location.origin,
        data: { type: WalletEvent.SPLICE_WALLET_REQUEST, request: { jsonrpc: '2.0', method, params }, target },
      }),
    );
  };
  return { browser, wallet: createExtensionWallet('second'), notify };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('routes calls and events to the selected extension and retains the identity from its connect notification', async () => {
  const { browser, wallet, notify } = createExtensionBrowser();
  expect(browser.postMessage).not.toHaveBeenCalled();
  const changed = vi.fn();
  const disconnected = vi.fn();
  wallet.subscribe(changed, disconnected);
  await wallet.connect();
  expect(disconnected).not.toHaveBeenCalled();
  expect(wallet.creationInstructions).toContain('Open Canton Wallet, choose Parties, then New.');
  expect(await wallet.listAccounts()).toEqual([allocated]);
  changed.mockClear();
  notify('first', 'accountsChanged', []);
  notify('second', 'accountsChanged', []);
  expect(changed).toHaveBeenCalledOnce();
  const result = wallet.approvePing(createPing('one'));
  notify('first', 'txChanged', { commandId: 'one', status: 'failed' });
  notify('second', 'txChanged', { commandId: 'other', status: 'failed' });
  notify('second', 'txChanged', { commandId: 'one', status: 'executed' });
  await result;
  expect(
    browser.postMessage.mock.calls.map(
      ([message]) => message.type === WalletEvent.SPLICE_WALLET_REQUEST && [message.target, message.request.method],
    ),
  ).toEqual(['connect', 'status', 'listAccounts', 'prepareExecute'].map((method) => ['second', method]));

  const lateFailure = vi.fn();
  const declined = wallet.approvePing(createPing('two'), lateFailure);
  notify('second', 'txChanged', {
    commandId: 'two',
    status: 'failed',
    error: { code: 4001, message: 'Rejected by the user' },
  });
  await expect(declined).rejects.toMatchObject({ code: 4001, message: 'Rejected by the user' });
  expect(lateFailure).not.toHaveBeenCalled();

  const interrupted = wallet.approvePing(createPing('three'));
  notify('second', 'statusChanged', { ...initialStatus, session: { userId: 'bob' } });
  expect(disconnected).toHaveBeenCalledOnce();
  await expect(interrupted).rejects.toThrow('disconnected');
  notify('second', 'accountsChanged', []);
  expect(changed).toHaveBeenCalledOnce();
});

it.each(['', '   '])('shows a fallback when the wallet failure message is %j', async (message) => {
  const { wallet, notify } = createExtensionBrowser();
  await wallet.connect();
  const approval = wallet.approvePing(createPing('ping'));
  notify('second', 'txChanged', { commandId: 'ping', status: 'failed', error: { code: -32003, message } });
  await expect(approval).rejects.toMatchObject({ code: -32003, message: 'The wallet transaction failed.' });
});

it('receives a late rejection after an official wallet timeout until the command or connection changes', async () => {
  vi.useFakeTimers();
  const { wallet, notify } = createExtensionBrowser();
  await wallet.connect();
  const lateFailure = vi.fn();
  const rejected = expect(wallet.approvePing(createPing('unknown'), lateFailure)).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(300_001);
  await rejected;
  const decline = (commandId: string) => {
    notify('second', 'txChanged', { commandId, status: 'failed', error: { code: 4001, message: 'Declined' } });
  };
  decline('unrelated');
  expect(lateFailure).not.toHaveBeenCalled();
  decline('unknown');
  decline('unknown');
  expect(lateFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 4001 }));
  const nextFailure = vi.fn();
  const approval = wallet.approvePing(createPing('another'), nextFailure);
  decline('unknown');
  wallet.dispose();
  await expect(approval).rejects.toThrow('disconnected');
  decline('another');
  expect(nextFailure).not.toHaveBeenCalled();
});

function createInjectedWallet(respond: (method: string) => unknown) {
  const events = new Map<string, (value: unknown) => void>();
  const injected = {
    request: vi.fn(({ method }: { method: string }) => Promise.resolve(respond(method))),
    on: (name: string, listener: (value: unknown) => void) => {
      events.set(name, listener);
    },
    removeListener: (name: string) => {
      events.delete(name);
    },
  };
  vi.stubGlobal('window', Object.assign(new EventTarget(), { canton: injected }));
  if (!window.canton) throw new Error('Expected the injected wallet.');
  const wallet = createExtensionWallet(window.canton);
  return { wallet, request: injected.request, events };
}

it('supports injected providers without assuming a creation UI or transaction notifications', async () => {
  const replies: Record<string, unknown> = {
    connect: connection,
    status: { ...initialStatus, provider: { id: 'independent' } },
    listAccounts: [allocated],
  };
  const { events, request, wallet } = createInjectedWallet((method) => replies[method] ?? null);
  await wallet.connect();
  expect(wallet.creationInstructions).toBeUndefined();
  expect(await wallet.listAccounts()).toEqual([allocated]);
  const failed = vi.fn();
  await wallet.approvePing(createPing('generic'), failed);
  expect(request).toHaveBeenLastCalledWith({
    method: 'prepareExecute',
    params: {
      commandId: 'generic',
      actAs: ['Alice::first'],
      synchronizerId: 'test::sync',
      commands: [
        {
          CreateCommand: {
            templateId: 'package:Canton.Internal.Ping:Ping',
            createArguments: { initiator: 'Alice::first', responder: 'Venue::operator', id: 'Link Alice to the DEX.' },
          },
        },
      ],
    },
  });
  expect(request.mock.calls.map(([{ method }]) => method)).toEqual([
    'connect',
    'status',
    'listAccounts',
    'prepareExecute',
  ]);
  const failure = { status: 'failed', error: { code: -32000, message: 'The wallet submission failed' } };
  events.get('txChanged')?.({ ...failure, commandId: 'another' });
  expect(failed).not.toHaveBeenCalled();
  events.get('txChanged')?.({ ...failure, commandId: 'generic' });
  events.get('txChanged')?.({ ...failure, commandId: 'generic' });
  expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...failure.error, outcome: 'failed' }));
  wallet.dispose();
  expect(events.size).toBe(0);
});

it('lets the user retry the same command when the extension refused to prepare it', async () => {
  const { request, wallet } = createInjectedWallet((method) => (method === 'connect' ? connection : initialStatus));
  await wallet.connect();
  const command = createPing('expired');
  request.mockRejectedValueOnce({ code: 4100, message: 'Unauthorized' });
  await expect(wallet.approvePing(command)).rejects.toMatchObject({
    outcome: 'not-submitted',
    code: 4100,
    message: 'Unauthorized',
  });
  await wallet.approvePing(command);
  expect(request.mock.calls.filter(([{ method }]) => method === 'prepareExecute')).toHaveLength(2);
  wallet.dispose();
});

it('keeps following the same Ping after an uncertain approval and only resubmits after a failure', async () => {
  const { events, request, wallet } = createInjectedWallet((method) => {
    if (method === 'connect') return connection;
    if (method === 'status') return initialStatus;
    return null;
  });
  await wallet.connect();
  const challenge = createPing('pending');
  const initialFailure = vi.fn();
  await wallet.approvePing(challenge, initialFailure);
  const newFailure = vi.fn();
  await expect(wallet.approvePing(challenge, newFailure, true)).rejects.toThrow('existing transaction approval');
  expect(request.mock.calls.filter(([{ method }]) => method === 'prepareExecute')).toHaveLength(1);

  events.get('txChanged')?.({
    commandId: challenge.preparationId,
    status: 'failed',
    error: { code: 4001, message: 'Rejected' },
  });
  expect(newFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 4001 }));
  expect(initialFailure).not.toHaveBeenCalled();

  await wallet.approvePing(challenge);
  events.get('txChanged')?.({ commandId: challenge.preparationId, status: 'executed' });
  await wallet.approvePing(challenge);
  expect(request.mock.calls.filter(([{ method }]) => method === 'prepareExecute')).toHaveLength(2);
  wallet.dispose();
});

it('disconnects on unreadable status rather than reusing a previous connected result', async () => {
  const { wallet, events } = createInjectedWallet((method) => (method === 'connect' ? connection : initialStatus));
  await wallet.connect();
  const disconnected = vi.fn();
  wallet.subscribe(vi.fn(), disconnected);
  events.get('statusChanged')?.(null);
  expect(disconnected).toHaveBeenCalledOnce();
  await expect(wallet.approvePing(createPing('disconnected'))).rejects.toThrow('disconnected');
});

it('reports an unreadable connect response as a wallet connection error', async () => {
  const { wallet } = createInjectedWallet(() => null);
  await expect(wallet.connect()).rejects.toThrow('Open your wallet, sign in and connect to the network.');
  wallet.dispose();
});

it.each(['connect', 'status'])('ignores a late %s response after the user leaves the wallet', async (method) => {
  const reply = Promise.withResolvers<unknown>();
  const { wallet, request } = createInjectedWallet((name) => (name === method ? reply.promise : connection));
  const operation = wallet.connect();
  await expect.poll(() => request.mock.calls.at(-1)?.[0].method).toBe(method);
  const cancelled = expect(operation).rejects.toThrow('disconnected');
  wallet.dispose();
  await cancelled;
  reply.resolve(method === 'status' ? { ...initialStatus, provider: { id: 'browser:ext:canton-wallet' } } : connection);
  await reply.promise;
  expect(wallet.creationInstructions).toBeUndefined();
  if (method === 'connect') expect(request).toHaveBeenCalledOnce();
});

it.each([
  { method: 'connect', call: (wallet: Cip103Wallet) => wallet.connect(), message: 'try connecting again' },
  { method: 'listAccounts', call: (wallet: Cip103Wallet) => wallet.listAccounts(), message: 'return its accounts' },
  {
    method: 'prepareExecute',
    call: (wallet: Cip103Wallet) => wallet.approvePing(createPing('timeout')),
    message: 'Check confirmation',
  },
])('times out if the injected provider never answers $method', async ({ method, call, message }) => {
  vi.useFakeTimers();
  const { wallet } = createInjectedWallet((name) =>
    name === method ? new Promise(() => {}) : name === 'connect' ? connection : initialStatus,
  );
  if (method !== 'connect') await wallet.connect();
  const timeout = expect(call(wallet)).rejects.toThrow(message);
  await vi.advanceTimersByTimeAsync(300_001);
  await timeout;
  wallet.dispose();
});

it.each(['network', 'session'] as const)(
  'detects a changed %s when the provider reuses its status object',
  async (field) => {
    const status = structuredClone(initialStatus);
    const { wallet, events } = createInjectedWallet((name) => (name === 'connect' ? connection : status));
    const disconnected = vi.fn();
    wallet.subscribe(vi.fn(), disconnected);
    await wallet.connect();
    if (field === 'network') status.network.networkId = 'another-network';
    else status.session.userId = 'bob';
    events.get('statusChanged')?.(status);
    expect(disconnected).toHaveBeenCalledOnce();
  },
);

it.each([
  ['connect', 'isConnected', 'connect to the network'],
  ['status', 'isNetworkConnected', 'disconnected'],
])('rejects a non-boolean flag in the %s response', async (method, flag, message) => {
  const invalid = { ...connection, [flag]: 'false' };
  const { wallet } = createInjectedWallet((name) =>
    name === 'connect' ? (method === 'connect' ? invalid : connection) : { connection: invalid },
  );
  await expect(wallet.connect()).rejects.toThrow(message);
  wallet.dispose();
});
