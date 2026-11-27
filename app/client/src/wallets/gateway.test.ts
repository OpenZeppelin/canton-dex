import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { gatewayWallet } from './gateway.js';

const wallets: ReturnType<typeof gatewayWallet>[] = [];
function gateway(endpoint: string, reference?: string, pickerWindow?: Window) {
  const wallet = gatewayWallet(endpoint, reference, pickerWindow);
  wallets.push(wallet);
  return wallet;
}

const rpc = 'https://gateway.example/api/v0/dapp';
it('accepts HTTPS and local HTTP gateway URLs and rejects unsafe destinations', () => {
  for (const url of [rpc, 'http://localhost:8080/api', 'http://127.0.0.1/api', 'http://[::1]/api']) {
    expect(() => gateway(url)).not.toThrow();
  }
  for (const url of [
    'invalid',
    'ftp://localhost/api',
    'http://remote.example',
    'http://user@localhost',
    'https://:password@wallet.example',
    rpc + '#',
    'http://localhost/api#fragment',
  ]) {
    expect(() => gatewayWallet(url)).toThrow(/gateway URL/);
  }
});

it('compares the configured creation endpoint without changing its query', () => {
  const reference = rpc + '?tenant=venue/';
  expect(gateway(rpc + '/?tenant=venue/', reference)).toHaveProperty('create');
  expect(gateway(rpc + '?tenant=venue', reference)).not.toHaveProperty('create');
});

it('treats an invalid demo URL as an unconfigured creation endpoint', () => {
  expect(gateway(rpc, 'bad default')).not.toHaveProperty('create');
});

it('offers reconnecting when the gateway login times out', async () => {
  vi.useFakeTimers();
  try {
    const login = gateway(rpc).connect();
    const timedOut = expect(login).rejects.toThrow('Connect the gateway again');
    await vi.advanceTimersByTimeAsync(300_000);
    await timedOut;
  } finally {
    vi.useRealTimers();
  }
});

const ui = new URL(rpc).origin;
const status = {
  connection: { isConnected: true, isNetworkConnected: true },
  session: { accessToken: 'session-a', userId: 'alice' },
  provider: { id: 'custom-wallet', providerType: 'remote' },
  network: { networkId: 'venue' },
};
const request = vi.fn<(method: string) => unknown>();
const prepareCount = () => request.mock.calls.filter(([method]) => method === 'prepareExecute').length;

class Popup {
  location = { href: '' };
  closed = false;
  focus = vi.fn();
  postMessage = vi.fn();
  close() {
    this.closed = true;
  }
}
const popups: Popup[] = [];
const stored = new Map<string, string>();
const browser = Object.assign(new EventTarget(), {
  location: { origin: 'https://dex.example' },
  sessionStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  },
  open: vi.fn(() => {
    const popup = new Popup();
    popups.push(popup);
    return popup;
  }),
});

let events: ReadableStreamDefaultController<Uint8Array>;
let streamSignal: AbortSignal | null | undefined;
function emit(type: string, value: unknown) {
  events.enqueue(new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify([value])}\n\n`));
}
async function interruptStream() {
  const prior = events;
  prior.enqueue(new TextEncoder().encode('retry: 1\n\n'));
  prior.close();
  await vi.waitFor(() => {
    expect(events).not.toBe(prior);
  });
}

function message(source: Popup | null, origin: string, data: unknown) {
  browser.dispatchEvent(Object.assign(new Event('message'), { source, origin, data }));
}

const fetchRpc = vi.fn(async (url: string | URL, init: RequestInit) => {
  if (new URL(url).pathname.endsWith('/events')) {
    streamSignal = init.signal;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        events = controller;
      },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
  }
  if (typeof init.body !== 'string') throw new Error('Expected a serialized RPC request.');
  const { method, id } = JSON.parse(init.body) as { method: string; id: string };
  return Response.json({ jsonrpc: '2.0', id, result: await request(method) });
});

beforeEach(() => {
  vi.clearAllMocks();
  stored.clear();
  popups.length = 0;
  vi.stubGlobal('window', browser);
  vi.stubGlobal('fetch', fetchRpc);
  request.mockImplementation((method) => {
    switch (method) {
      case 'connect':
        return { userUrl: ui + '/gateway/login/' };
      case 'status':
        return status;
      case 'prepareExecute':
        return { userUrl: ui + '/gateway/approve/' };
      case 'listAccounts':
        return [{ partyId: 'alice::fingerprint', primary: true, status: 'allocated' }];
      default:
        throw new Error('Unexpected method ' + method);
    }
  });
});
afterEach(() => {
  for (const wallet of wallets.splice(0)) wallet.dispose();
  vi.unstubAllGlobals();
});

async function openLogin(wallet: ReturnType<typeof gateway>, login: string) {
  const connected = wallet.connect();
  const popup = popups.at(-1);
  if (!popup) throw new Error('The login window must open synchronously.');
  await vi.waitFor(() => {
    expect(popup.location.href).toBe(login);
  });
  return { popup, connected };
}

const tokenMessage = (token: string) => ({ type: 'SPLICE_WALLET_IDP_AUTH_SUCCESS', token });
async function authenticate(wallet: ReturnType<typeof gateway>) {
  const { popup, connected } = await openLogin(wallet, ui + '/gateway/login/');
  message(popup, ui, tokenMessage('session-a'));
  await connected;
  return popup;
}

it('disconnects the wallet and closes its authenticated stream when the network goes offline', async () => {
  const wallet = gateway(rpc);
  await authenticate(wallet);
  const changed = vi.fn();
  const disconnected = vi.fn();
  const unsubscribe = wallet.subscribe(changed, disconnected);
  expect(await wallet.accounts()).toEqual([expect.objectContaining({ primary: true })]);
  emit('accountsChanged', []);
  await vi.waitFor(() => {
    expect(changed).toHaveBeenCalledOnce();
  });
  emit('statusChanged', { ...status, connection: { isConnected: true, isNetworkConnected: false } });
  await vi.waitFor(() => {
    expect(disconnected).toHaveBeenCalledOnce();
  });
  expect(streamSignal?.aborted).toBe(true);
  expect(() => wallet.reserve?.()).toThrow();
  unsubscribe();
  const other = gateway('https://other.example/api/v0/dapp');
  const connection = other.connect();
  expect(new Headers(fetchRpc.mock.calls.at(-1)?.[1].headers).has('Authorization')).toBe(false);
  other.dispose();
  await expect(connection).rejects.toThrow();
});

it('requires the signed-in user before restoring Gateway approvals', async () => {
  request.mockReturnValueOnce({ userUrl: ui + '/gateway/login/' }).mockReturnValueOnce({
    ...status,
    session: { accessToken: 'session-a' },
  });
  await expect(authenticate(gateway(rpc))).rejects.toThrow('did not identify the signed-in wallet user');
  expect(prepareCount()).toBe(0);
});

it('notifies the wizard when the page leaves so a restored page can reconnect', async () => {
  const wallet = gateway(rpc);
  await authenticate(wallet);
  const changed = vi.fn();
  const disconnected = vi.fn();
  wallet.subscribe(changed, disconnected);

  browser.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
  expect(disconnected).toHaveBeenCalledOnce();
  expect(streamSignal?.aborted).toBe(true);
  browser.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  browser.dispatchEvent(new Event('focus'));
  expect(changed).not.toHaveBeenCalled();

  const next = gateway(rpc);
  await authenticate(next);
  expect(await next.accounts()).toEqual([expect.objectContaining({ primary: true })]);
});

it.each([
  ['statusChanged', '{'],
  ['txChanged', '{'],
  ['txChanged', '[]'],
])('ends a pending approval when %s contains an unreadable event (%s)', async (event, data) => {
  const wallet = gateway(rpc);
  await authenticate(wallet);
  const disconnected = vi.fn();
  wallet.subscribe(vi.fn(), disconnected);
  const submitted = wallet.submit({ commandId: 'ping', commands: [] });
  await vi.waitFor(() => {
    expect(popups.at(-1)?.location.href).toBe(ui + '/gateway/approve/');
  });
  const interrupted = expect(submitted).rejects.toThrow('The wallet disconnected');
  events.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${data}\n\n`));
  await interrupted;
  expect(disconnected).toHaveBeenCalledOnce();
  expect(streamSignal?.aborted).toBe(true);
  expect(popups.at(-1)?.closed).toBe(true);
});

it('moves the open SDK picker into the login flow without opening a second window', async () => {
  const invalid = new Popup();
  expect(() => gateway('bad URL', rpc, invalid as unknown as Window)).toThrow('complete HTTP');
  expect(invalid.closed).toBe(true);

  const picker = new Popup();
  const wallet = gateway(rpc, rpc, picker as unknown as Window);
  const connected = wallet.connect();
  await vi.waitFor(() => {
    expect(picker.location.href).toBe(ui + '/gateway/login/');
  });
  expect(browser.open).not.toHaveBeenCalled();
  message(new Popup(), ui, tokenMessage('wrong-window'));
  message(picker, ui, tokenMessage('session-a'));
  await connected;
  expect(picker.closed).toBe(true);
  wallet.create?.();
  expect(browser.open).toHaveBeenCalledOnce();
});

it('rejects a third-party login URL before navigation and never sends its token', async () => {
  request.mockReturnValue({ userUrl: 'https://another-wallet.example/login/' });
  await expect(gateway(rpc).connect()).rejects.toThrow('Enter its canonical gateway URL');
  const popup = popups.at(-1) ?? null;
  expect(popup?.location.href).toBe('');
  message(popup, 'https://another-wallet.example', {
    type: 'SPLICE_WALLET_IDP_AUTH_SUCCESS',
    token: 'different-session',
  });
  expect(request).toHaveBeenCalledExactlyOnceWith('connect');
});

it('recognizes a configured loopback alias for login and primary-account checks only', async () => {
  const demo = 'http://localhost:8030';
  const endpoint = 'http://127.0.0.1:8030/api?demo=1';
  const reference = demo + '/api?demo=1';
  request.mockImplementation((method) =>
    method === 'connect'
      ? { userUrl: demo + '/login/' }
      : { ...status, provider: { id: 'remote-da', providerType: 'remote' } },
  );
  const wallet = gateway(endpoint, reference);
  const { popup, connected } = await openLogin(wallet, demo + '/login/');
  message(new Popup(), demo, tokenMessage('wrong-window'));
  message(popup, new URL(endpoint).origin, tokenMessage('wrong-origin'));
  message(popup, demo, tokenMessage('session-a'));
  await connected;
  expect(popup.closed).toBe(true);
  expect(wallet.requiresPrimary).toBe(true);
  expect(wallet).not.toHaveProperty('create');
  const sse = fetchRpc.mock.calls.at(-1);
  expect(String(sse?.[0])).toBe('http://127.0.0.1:8030/api/events?demo=1');
  expect(new Headers(sse?.[1].headers).get('Authorization')).toBe('Bearer session-a');
  for (const other of [
    'http://127.0.0.1:8031/api?demo=1',
    'http://127.0.0.1:8030/other?demo=1',
    'http://127.0.0.1:8030/api?demo=2',
  ]) {
    const untrusted = gateway(other, reference);
    await expect(untrusted.connect()).rejects.toThrow('Enter its canonical gateway URL');
  }
});

it('opens the reference creation page and waits for the matching Ping execution', async () => {
  const wallet = gateway(rpc, rpc + '/');
  const login = await authenticate(wallet);
  wallet.create?.();
  const creation = popups[1];
  expect(creation?.location.href).toBe(ui + '/gateway/parties/add/');
  // The OAuth callback finishes its own redirect after notifying the dApp.
  login.location.href = ui + '/gateway/parties/';
  message(login, ui, { type: 'SPLICE_WALLET_LOGOUT' });
  expect(creation?.location.href).toBe(ui + '/gateway/parties/add/');
  wallet.reserve?.();
  expect(creation?.closed).toBe(true);
  const approval = popups[2];
  const submitted = wallet.submit({ commandId: 'ping', commands: [] });
  await vi.waitFor(() => {
    expect(approval?.location.href).toBe(ui + '/gateway/approve/');
  });
  emit('txChanged', { commandId: 'other', status: 'failed' });
  emit('txChanged', { commandId: 'ping', status: 'executed' });
  await submitted;
  wallet.release?.();
  expect(approval?.closed).toBe(true);
});

it('reopens a dismissed approval without preparing another transaction for the same challenge', async () => {
  const wallet = gateway(rpc);
  await authenticate(wallet);
  await interruptStream(); // A gap before this transaction does not affect its recovery.
  const command = { commandId: 'same-ping', commands: [] };
  const submitted = wallet.submit(command);
  const popup = popups.at(-1);
  await vi.waitFor(() => {
    expect(popup?.location.href).toBe(ui + '/gateway/approve/');
  });
  popup?.close();
  await expect(submitted).rejects.toThrow('Check this Ping in your wallet’s activity');

  const lateFailure = vi.fn();
  const reopened = wallet.submit(command, lateFailure);
  await vi.waitFor(() => {
    expect(popups.at(-1)?.location.href).toBe(ui + '/gateway/approve/');
  });
  expect(request.mock.calls.filter(([method]) => method === 'prepareExecute')).toHaveLength(1);
  emit('txChanged', { commandId: command.commandId, status: 'failed', error: { code: 4001, message: 'Rejected' } });
  await expect(reopened).rejects.toMatchObject({ code: 4001 });
  expect(lateFailure).not.toHaveBeenCalled();

  const next = wallet.submit(command);
  expect(request.mock.calls.filter(([method]) => method === 'prepareExecute')).toHaveLength(2);
  emit('txChanged', { commandId: command.commandId, status: 'executed' });
  await next;
});

it.each(['response lost', 'invalid URL', 'foreign URL'])(
  'keeps a single approval when the Gateway returns %s',
  async (outcome) => {
    const wallet = gateway(rpc);
    await authenticate(wallet);
    const command = { commandId: 'one-ping', commands: [] };
    request.mockImplementationOnce(() => {
      if (outcome === 'response lost') throw new TypeError('simulated dropped response');
      return { userUrl: outcome === 'invalid URL' ? 'invalid' : 'https://other.example/approval' };
    });
    await expect(wallet.submit(command)).rejects.toThrow('Check this Ping in your wallet’s activity');
    await expect(wallet.submit(command)).rejects.toThrow('Check this Ping in your wallet’s activity');
    expect(prepareCount()).toBe(1);
    expect([...stored]).toEqual([
      [expect.stringMatching(/^canton-dex:gateway-approval:[a-f0-9]{64}:one-ping$/), 'pending'],
    ]);
    wallet.dispose();

    const restored = gateway(rpc + '/');
    await authenticate(restored);
    await expect(restored.submit(command)).rejects.toThrow('Check this Ping in your wallet’s activity');
    emit('txChanged', { commandId: 'unrelated', status: 'executed' });
    emit('txChanged', { commandId: command.commandId, status: 'executed' });
    await vi.waitFor(() => {
      expect([...stored.values()]).toEqual(['executed']);
    });
    await restored.submit(command);
    restored.dispose();

    const reconnected = gateway(rpc);
    await authenticate(reconnected);
    const windows = popups.length;
    await reconnected.submit(command);
    expect(popups).toHaveLength(windows);
    expect(prepareCount()).toBe(1);
  },
);

it.each(['endpoint', 'user', 'network', 'command'])(
  'isolates uncertain approvals when the %s changes',
  async (scope) => {
    const wallet = gateway(rpc);
    await authenticate(wallet);
    const command = { commandId: 'uncertain-ping', commands: [] };
    request.mockRejectedValueOnce(new TypeError('simulated dropped response'));
    await expect(wallet.submit(command)).rejects.toThrow('Check this Ping in your wallet’s activity');
    wallet.dispose();

    const other = gateway(scope === 'endpoint' ? rpc + '-other' : rpc);
    request.mockReturnValueOnce({ userUrl: ui + '/gateway/login/' }).mockReturnValueOnce({
      ...status,
      session: { ...status.session, userId: scope === 'user' ? 'bob' : status.session.userId },
      network: { networkId: scope === 'network' ? 'second' : status.network.networkId },
    });
    await authenticate(other);
    const nextCommand = scope === 'command' ? { ...command, commandId: 'next-ping' } : command;
    const submitted = other.submit(nextCommand);
    await vi.waitFor(() => {
      expect(popups.at(-1)?.location.href).toBe(ui + '/gateway/approve/');
    });
    emit('txChanged', { commandId: nextCommand.commandId, status: 'executed' });
    await submitted;
    expect(prepareCount()).toBe(2);
    expect([...stored.values()].sort()).toEqual(['executed', 'pending']);
  },
);

it('allows the first approval without session storage and resumes an uncertain command without preparing it again', async () => {
  const storage = vi.spyOn(browser.sessionStorage, 'setItem').mockImplementation(() => {
    throw new Error('Storage unavailable');
  });
  try {
    const wallet = gateway(rpc);
    await authenticate(wallet);
    const command = { commandId: 'no-storage-ping', commands: [] };
    request.mockRejectedValueOnce(new TypeError('simulated dropped response'));
    await expect(wallet.submit(command)).rejects.toThrow('Check this Ping in your wallet’s activity');
    expect(prepareCount()).toBe(1);
    wallet.dispose();

    const restored = gateway(rpc);
    await authenticate(restored);
    const lateFailure = vi.fn();
    await expect(restored.submit(command, lateFailure, true)).rejects.toThrow(
      'Check this Ping in your wallet’s activity',
    );
    expect(prepareCount()).toBe(1);
    emit('txChanged', { commandId: command.commandId, status: 'failed', error: { code: 4001, message: 'Declined' } });
    await vi.waitFor(() => {
      expect(lateFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 4001 }));
    });
    const retried = restored.submit(command, undefined, true);
    await vi.waitFor(() => {
      expect(popups.at(-1)?.location.href).toBe(ui + '/gateway/approve/');
    });
    emit('txChanged', { commandId: command.commandId, status: 'executed' });
    await retried;
    await restored.submit(command, undefined, true);
    expect(prepareCount()).toBe(2);
  } finally {
    storage.mockRestore();
  }
});

it('delivers a rejection received after the popup closes to the current command once', async () => {
  const wallet = gateway(rpc);
  await authenticate(wallet);
  const command = { commandId: 'dismissed-ping', commands: [] };
  const lateFailure = vi.fn();
  const submitted = wallet.submit(command, lateFailure);
  await vi.waitFor(() => {
    expect(popups.at(-1)?.location.href).toBe(ui + '/gateway/approve/');
  });
  popups.at(-1)?.close();
  await expect(submitted).rejects.toThrow('Wallet window closed');
  const rejected = { commandId: command.commandId, status: 'failed', error: { code: 4001, message: 'User declined' } };
  emit('txChanged', rejected);
  emit('txChanged', rejected);
  await vi.waitFor(() => {
    expect(lateFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 4001 }));
  });
  expect(stored.size).toBe(0);
  const next = wallet.submit(command);
  await vi.waitFor(() => {
    expect(prepareCount()).toBe(2);
  });
  emit('txChanged', { commandId: command.commandId, status: 'executed' });
  await next;
});

it.each(['open', 'closed'])('delivers an explicit RPC rejection once with the popup %s', async (state) => {
  const wallet = gateway(rpc);
  await authenticate(wallet);
  const command = { commandId: 'gateway-declined', commands: [] };
  const declined = { code: 4001, message: 'Declined in the wallet' };
  let reply!: () => void;
  fetchRpc.mockImplementationOnce(
    (_url, init) =>
      new Promise((resolve) => {
        if (typeof init.body !== 'string') throw new Error('Expected a serialized RPC request.');
        const { id } = JSON.parse(init.body) as { id: string };
        reply = () => {
          resolve(Response.json({ jsonrpc: '2.0', id, error: declined }));
        };
      }),
  );
  const lateFailure = vi.fn();
  const submitted = wallet.submit(command, lateFailure);
  if (state === 'closed') {
    popups.at(-1)?.close();
    await expect(submitted).rejects.toThrow('Wallet window closed');
    reply();
    await vi.waitFor(() => {
      expect(lateFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(declined));
    });
  } else {
    reply();
    await expect(submitted).rejects.toMatchObject(declined);
    expect(lateFailure).not.toHaveBeenCalled();
  }
  expect(stored.size).toBe(0);
  const retried = wallet.submit(command);
  await vi.waitFor(() => {
    expect(popups.at(-1)?.location.href).toBe(ui + '/gateway/approve/');
  });
  emit('txChanged', { commandId: command.commandId, status: 'executed' });
  await retried;
});

it.each(['before prepare', 'during prepare'])(
  'requires checking wallet activity after a stream gap %s',
  async (gap) => {
    const wallet = gateway(rpc);
    await authenticate(wallet);
    const command = { commandId: 'unconfirmed-ping', commands: [] };
    const approvalUrl = ui + '/gateway/approve/';
    let finishReconnect: ((response: Response) => void) | undefined;
    if (gap === 'before prepare') {
      fetchRpc.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishReconnect = resolve;
          }),
      );
      events.enqueue(new TextEncoder().encode('retry: 1\n\n'));
      events.close();
      await vi.waitFor(() => {
        expect(finishReconnect).toBeDefined();
      });
    }
    let reply: (() => void) | undefined;
    if (gap === 'during prepare') {
      request.mockReturnValueOnce(
        new Promise((resolve) => {
          reply = () => {
            resolve({ userUrl: approvalUrl });
          };
        }),
      );
    }
    const submitted = wallet.submit(command);
    finishReconnect?.(new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } }));
    const popup = popups.at(-1);
    if (reply) {
      await interruptStream();
      reply();
    }
    await vi.waitFor(() => {
      expect(popup?.location.href).toBe(approvalUrl);
    });
    popup?.close();
    await expect(submitted).rejects.toThrow('Wallet window closed');

    await expect(wallet.submit(command)).rejects.toThrow('If it is pending, approve it there');
    expect(popups.at(-1)?.location.href).toBe('');
    expect(request.mock.calls.filter(([method]) => method === 'prepareExecute')).toHaveLength(1);
    wallet.dispose();
    const reconnected = gateway(rpc);
    await authenticate(reconnected);
    const lateFailure = vi.fn();
    await expect(reconnected.submit(command, lateFailure)).rejects.toThrow('Check this Ping in your wallet’s activity');
    expect(request.mock.calls.filter(([method]) => method === 'prepareExecute')).toHaveLength(1);
    emit('txChanged', { commandId: command.commandId, status: 'failed', error: { code: 4001, message: 'Rejected' } });
    await vi.waitFor(() => {
      expect(lateFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 4001 }));
    });
    const retried = reconnected.submit(command);
    await vi.waitFor(() => {
      expect(popups.at(-1)?.location.href).toBe(approvalUrl);
    });
    expect(request.mock.calls.filter(([method]) => method === 'prepareExecute')).toHaveLength(2);
    emit('txChanged', { commandId: command.commandId, status: 'executed' });
    await retried;
  },
);
