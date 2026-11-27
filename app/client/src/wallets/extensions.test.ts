// @vitest-environment jsdom
import { WalletEvent, type SpliceMessage } from '@canton-network/core-types';
import { afterEach, expect, it, vi } from 'vitest';
import { extensionWallet } from './extensions.js';
import type { PartyWallet } from './party-wallet.js';

const connection = { isConnected: true, isNetworkConnected: true };
const initialStatus = { connection, network: { networkId: 'localnet' }, session: { userId: 'alice' } };
const allocated = { partyId: 'Alice::first', status: 'allocated', primary: true };

function extensionBrowser() {
  const browser = Object.assign(new EventTarget(), {
    postMessage: vi.fn((message: SpliceMessage) => {
      if (message.type !== WalletEvent.SPLICE_WALLET_REQUEST) return;
      const { method, id } = message.request;
      const results: Record<string, unknown> = {
        connect: connection,
        status: { connection, provider: { id: 'browser:ext:canton-wallet' } },
        listAccounts: [allocated, { partyId: 'Alice::pending', status: 'pending' }],
        prepareExecute: null,
      };
      queueMicrotask(() => {
        if (method === 'connect') notify('second', 'statusChanged', initialStatus);
        browser.dispatchEvent(
          new MessageEvent('message', {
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
        data: { type: WalletEvent.SPLICE_WALLET_REQUEST, request: { jsonrpc: '2.0', method, params }, target },
      }),
    );
  };
  return { browser, wallet: extensionWallet('second'), notify };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('routes calls and events to the selected extension and retains the identity from its connect notification', async () => {
  const { browser, wallet, notify } = extensionBrowser();
  expect(browser.postMessage).not.toHaveBeenCalled();
  const changed = vi.fn();
  const disconnected = vi.fn();
  wallet.subscribe(changed, disconnected);
  await wallet.connect();
  expect(disconnected).not.toHaveBeenCalled();
  expect(wallet.creationInstructions).toContain('Open Canton Wallet, choose Parties, then New.');
  expect(await wallet.accounts()).toEqual([allocated]);
  changed.mockClear();
  notify('first', 'accountsChanged', []);
  notify('second', 'accountsChanged', []);
  expect(changed).toHaveBeenCalledOnce();
  const result = wallet.submit({ commandId: 'one', commands: [] });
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
  const declined = wallet.submit({ commandId: 'two', commands: [] }, lateFailure);
  notify('second', 'txChanged', {
    commandId: 'two',
    status: 'failed',
    error: { code: 4001, message: 'Rejected by the user' },
  });
  await expect(declined).rejects.toMatchObject({ code: 4001, message: 'Rejected by the user' });
  expect(lateFailure).not.toHaveBeenCalled();

  const interrupted = wallet.submit({ commandId: 'three', commands: [] });
  notify('second', 'statusChanged', { ...initialStatus, session: { userId: 'bob' } });
  expect(disconnected).toHaveBeenCalledOnce();
  await expect(interrupted).rejects.toThrow('disconnected');
  notify('second', 'accountsChanged', []);
  expect(changed).toHaveBeenCalledOnce();
});

it('receives a late rejection after an official wallet timeout until the command or connection changes', async () => {
  vi.useFakeTimers();
  const { wallet, notify } = extensionBrowser();
  await wallet.connect();
  const lateFailure = vi.fn();
  const rejected = expect(wallet.submit({ commandId: 'unknown', commands: [] }, lateFailure)).rejects.toThrow(
    'timed out',
  );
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
  const approval = wallet.submit({ commandId: 'another', commands: [] }, nextFailure);
  decline('unknown');
  wallet.dispose();
  await expect(approval).rejects.toThrow('disconnected');
  decline('another');
  expect(nextFailure).not.toHaveBeenCalled();
});

function injectedWallet(respond: (method: string) => unknown) {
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
  const wallet = extensionWallet(window.canton);
  return { wallet, request: injected.request, events };
}

it('supports injected providers without assuming a creation UI or transaction notifications', async () => {
  const { events, request, wallet } = injectedWallet((method) =>
    method === 'connect'
      ? connection
      : method === 'status'
        ? {
            ...initialStatus,
            provider: { id: 'independent' },
          }
        : method === 'listAccounts'
          ? [allocated]
          : null,
  );
  await wallet.connect();
  expect(wallet.creationInstructions).toBeUndefined();
  expect(await wallet.accounts()).toEqual([allocated]);
  const failed = vi.fn();
  await wallet.submit({ commandId: 'generic', commands: [] }, failed);
  expect(request).toHaveBeenLastCalledWith({
    method: 'prepareExecute',
    params: { commandId: 'generic', commands: [] },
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
  expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(failure.error));
  wallet.dispose();
  expect(events.size).toBe(0);
});

it.each(['connect', 'status'])('ignores a late %s response after the user leaves the wallet', async (method) => {
  let reply!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    reply = resolve;
  });
  const { wallet, request } = injectedWallet((name) => (name === method ? pending : connection));
  const operation = wallet.connect();
  await vi.waitFor(() => {
    expect(request.mock.calls.at(-1)?.[0].method).toBe(method);
  });
  const cancelled = expect(operation).rejects.toThrow('disconnected');
  wallet.dispose();
  await cancelled;
  reply(method === 'status' ? { ...initialStatus, provider: { id: 'browser:ext:canton-wallet' } } : connection);
  await pending;
  expect(wallet.creationInstructions).toBeUndefined();
  if (method === 'connect') expect(request).toHaveBeenCalledOnce();
});

it.each([
  { method: 'connect', call: (wallet: PartyWallet) => wallet.connect(), message: 'try connecting again' },
  { method: 'listAccounts', call: (wallet: PartyWallet) => wallet.accounts(), message: 'return its accounts' },
  {
    method: 'prepareExecute',
    call: (wallet: PartyWallet) => wallet.submit({ commandId: 'timeout', commands: [] }),
    message: 'Check confirmation',
  },
])('times out if the injected provider never answers $method', async ({ method, call, message }) => {
  vi.useFakeTimers();
  const { wallet } = injectedWallet((name) =>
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
    const { wallet, events } = injectedWallet((name) => (name === 'connect' ? connection : status));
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
  const { wallet } = injectedWallet((name) =>
    name === 'connect' ? (method === 'connect' ? invalid : connection) : { connection: invalid },
  );
  await expect(wallet.connect()).rejects.toThrow(message);
  wallet.dispose();
});
