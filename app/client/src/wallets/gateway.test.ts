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
const loginUrl = ui + '/gateway/login/';
const approvalUrl = ui + '/gateway/approve/';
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
  await expect.poll(() => events).not.toBe(prior);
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
        return { userUrl: loginUrl };
      case 'status':
        return status;
      case 'prepareExecute':
        return { userUrl: approvalUrl };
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

function expectLateRejection(callback: ReturnType<typeof vi.fn>, error = { code: 4001 }) {
  return vi.waitFor(() => {
    expect(callback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(error));
  });
}

function waitForApproval() {
  return expect.poll(() => popups.at(-1)?.location.href).toBe(approvalUrl);
}

async function openLogin(wallet: ReturnType<typeof gateway>, login = loginUrl) {
  const connected = wallet.connect();
  const popup = popups.at(-1);
  if (!popup) throw new Error('The login window must open synchronously.');
  await expect.poll(() => popup.location.href).toBe(login);
  return { popup, connected };
}

const tokenMessage = (token: string) => ({ type: 'SPLICE_WALLET_IDP_AUTH_SUCCESS', token });
async function authenticate(wallet: ReturnType<typeof gateway>) {
  const { popup, connected } = await openLogin(wallet);
  message(popup, ui, tokenMessage('session-a'));
  await connected;
  return popup;
}

async function authenticatedGateway(endpoint = rpc) {
  const wallet = gateway(endpoint);
  await authenticate(wallet);
  return wallet;
}

it('disconnects the wallet and closes its authenticated stream when the network goes offline', async () => {
  const wallet = await authenticatedGateway();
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
  request.mockReturnValueOnce({ userUrl: loginUrl }).mockReturnValueOnce({
    ...status,
    session: { accessToken: 'session-a' },
  });
  await expect(authenticate(gateway(rpc))).rejects.toThrow('did not identify the signed-in wallet user');
  expect(prepareCount()).toBe(0);
});

it('notifies the wizard when the page leaves so a restored page can reconnect', async () => {
  const wallet = await authenticatedGateway();
  const changed = vi.fn();
  const disconnected = vi.fn();
  wallet.subscribe(changed, disconnected);

  browser.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
  expect(disconnected).toHaveBeenCalledOnce();
  expect(streamSignal?.aborted).toBe(true);
  browser.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  browser.dispatchEvent(new Event('focus'));
  expect(changed).not.toHaveBeenCalled();

  const next = await authenticatedGateway();
  expect(await next.accounts()).toEqual([expect.objectContaining({ primary: true })]);
});

it.each([
  ['statusChanged', '{'],
  ['txChanged', '{'],
  ['txChanged', '[]'],
])('ends a pending approval when %s contains an unreadable event (%s)', async (event, data) => {
  const wallet = await authenticatedGateway();
  const disconnected = vi.fn();
  wallet.subscribe(vi.fn(), disconnected);
  const submitted = wallet.submit({ commandId: 'ping', commands: [] });
  await waitForApproval();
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
  await expect.poll(() => picker.location.href).toBe(loginUrl);
  expect(browser.open).not.toHaveBeenCalled();
  message(new Popup(), ui, tokenMessage('wrong-window'));
  message(picker, ui, tokenMessage('session-a'));
  await connected;
  expect(picker.closed).toBe(true);
  wallet.create?.();
  expect(browser.open).toHaveBeenCalledOnce();
});

it('opens the official creation route in the picker, then refreshes the authenticated accounts when the trader returns', async () => {
  const picker = new Popup();
  const wallet = gateway(rpc, rpc, picker as unknown as Window);
  const verified = Promise.withResolvers<typeof status>();
  request.mockReturnValueOnce({ userUrl: loginUrl }).mockReturnValueOnce(verified.promise);
  const connecting = wallet.connect({ userId: 'alice', openForm: true });
  await expect.poll(() => picker.location.href).toBe(loginUrl);
  message(picker, ui, tokenMessage('session-a'));
  picker.location.href = ui + '/gateway/parties/';
  message(picker, ui, tokenMessage('session-a'));
  await vi.waitFor(() => {
    expect(request).toHaveBeenCalledWith('status');
  });
  expect(picker.location.href).toBe(ui + '/gateway/parties/');
  await wallet.accounts();
  expect(new Headers(fetchRpc.mock.calls.at(-1)?.[1].headers).has('Authorization')).toBe(false);
  verified.resolve(status);
  await connecting;
  expect(picker.location.href).toBe(ui + '/gateway/parties/add/');
  expect(picker.closed).toBe(false);
  const changed = vi.fn();
  wallet.subscribe(changed, vi.fn());
  picker.close();
  await vi.waitFor(() => {
    expect(changed).toHaveBeenCalledOnce();
  });
  expect(await wallet.accounts()).toEqual([expect.objectContaining({ partyId: 'alice::fingerprint', primary: true })]);
  expect(new Headers(fetchRpc.mock.calls.at(-1)?.[1].headers).get('Authorization')).toBe('Bearer session-a');
  expect(browser.open).not.toHaveBeenCalled();
});

it('leaves a mismatched account open only for sign-out and drops its token and subsequent popup messages', async () => {
  const picker = new Popup();
  const wallet = gateway(rpc, rpc, picker as unknown as Window);
  const connecting = wallet.connect({ userId: 'bob', openForm: true });
  await expect.poll(() => picker.location.href).toBe(loginUrl);
  message(picker, ui, tokenMessage('session-a'));
  picker.location.href = ui + '/gateway/parties/';
  message(picker, ui, tokenMessage('session-a'));
  await expect(connecting).rejects.toThrow('Sign out in the open Wallet Gateway window');
  expect(picker.location.href).toBe(ui + '/gateway/parties/');
  expect(picker.closed).toBe(false);
  const changed = vi.fn();
  const disconnected = vi.fn();
  wallet.subscribe(changed, disconnected);
  message(picker, ui, tokenMessage('another-token'));
  message(picker, ui, { type: 'SPLICE_WALLET_LOGOUT' });
  expect(changed).not.toHaveBeenCalled();
  expect(disconnected).not.toHaveBeenCalled();
  await expect(wallet.accounts()).rejects.toThrow('The wallet disconnected');
  expect(request.mock.calls).toEqual([['connect'], ['status']]);
  wallet.dispose();
  expect(picker.closed).toBe(false);
});

it('discards the connection if the account changes while Gateway checks the session', async () => {
  const verified = Promise.withResolvers<typeof status>();
  request.mockReturnValueOnce({ userUrl: loginUrl }).mockReturnValueOnce(verified.promise);
  const wallet = gateway(rpc);
  const { popup, connected } = await openLogin(wallet);
  message(popup, ui, tokenMessage('session-a'));
  await vi.waitFor(() => {
    expect(request).toHaveBeenCalledWith('status');
  });
  message(popup, ui, tokenMessage('session-b'));
  await expect(connected).rejects.toThrow('The wallet disconnected');
  verified.resolve(status);
  expect(popup.closed).toBe(true);
  await expect(wallet.accounts()).rejects.toThrow('The wallet disconnected');
});

it('rejects a third-party login URL before navigation and never sends its token', async () => {
  request.mockReturnValue({ userUrl: 'https://another-wallet.example/login/' });
  await expect(gateway(rpc).connect()).rejects.toThrow('Enter its canonical gateway URL');
  const popup = popups.at(-1) ?? null;
  expect(popup?.location.href).toBe('');
  message(popup, 'https://another-wallet.example', tokenMessage('different-session'));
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
  await expect.poll(() => approval?.location.href).toBe(approvalUrl);
  emit('txChanged', { commandId: 'other', status: 'failed' });
  emit('txChanged', { commandId: 'ping', status: 'executed' });
  await submitted;
  wallet.release?.();
  expect(approval?.closed).toBe(true);
});

it('routes a dismissed approval’s late receipt to its command while another approval is open', async () => {
  const wallet = await authenticatedGateway();
  const command = {
    commandId: 'exercise',
    commands: [
      { ExerciseCommand: { templateId: 'pkg:Market:Offer', contractId: 'cid', choice: 'Accept', choiceArgument: {} } },
    ],
  };
  const onExecuted = vi.fn();
  const submission = wallet.submit(command, undefined, false, onExecuted);
  await waitForApproval();
  popups.at(-1)?.close();
  await expect(submission).rejects.toThrow('Wallet window closed');
  const next = wallet.submit({ ...command, commandId: 'next' });
  await waitForApproval();
  const payload = { updateId: 'ledger-update', completionOffset: 41 };
  emit('txChanged', { commandId: command.commandId, status: 'executed', payload });
  await expect.poll(() => onExecuted.mock.calls).toEqual([[payload]]);
  const nextReceipt = { updateId: 'next-update', completionOffset: 42 };
  emit('txChanged', { commandId: 'next', status: 'executed', payload: nextReceipt });
  await expect(next).resolves.toEqual(nextReceipt);
  await expect(wallet.submit(command)).resolves.toEqual(payload);
  expect(prepareCount()).toBe(2);
});

it('reopens a dismissed approval without preparing another transaction for the same challenge', async () => {
  const wallet = await authenticatedGateway();
  await interruptStream(); // A gap before this transaction does not affect its recovery.
  const command = { commandId: 'same-ping', commands: [] };
  const submitted = wallet.submit(command);
  const popup = popups.at(-1);
  await expect.poll(() => popup?.location.href).toBe(approvalUrl);
  popup?.close();
  await expect(submitted).rejects.toThrow('Check this transaction in your wallet’s activity');

  const lateFailure = vi.fn();
  const reopened = wallet.submit(command, lateFailure);
  await waitForApproval();
  expect(prepareCount()).toBe(1);
  emit('txChanged', { commandId: command.commandId, status: 'failed', error: { code: 4001, message: 'Rejected' } });
  await expect(reopened).rejects.toMatchObject({ code: 4001 });
  expect(lateFailure).not.toHaveBeenCalled();

  const next = wallet.submit(command);
  expect(prepareCount()).toBe(2);
  emit('txChanged', { commandId: command.commandId, status: 'executed' });
  await next;
});

it.each(['response lost', 'invalid URL', 'foreign URL'])(
  'keeps a single approval when the Gateway returns %s',
  async (outcome) => {
    const wallet = await authenticatedGateway();
    const command = { commandId: 'one-ping', commands: [] };
    request.mockImplementationOnce(() => {
      if (outcome === 'response lost') throw new TypeError('simulated dropped response');
      return { userUrl: outcome === 'invalid URL' ? 'invalid' : 'https://other.example/approval' };
    });
    await expect(wallet.submit(command)).rejects.toThrow('Check this transaction in your wallet’s activity');
    await expect(wallet.submit(command)).rejects.toThrow('Check this transaction in your wallet’s activity');
    expect(prepareCount()).toBe(1);
    expect([...stored]).toEqual([
      [expect.stringMatching(/^canton-dex:gateway-approval:[a-f0-9]{64}:one-ping$/), 'pending'],
    ]);
    wallet.dispose();

    const restored = await authenticatedGateway(rpc + '/');
    await expect(restored.submit(command)).rejects.toThrow('Check this transaction in your wallet’s activity');
    emit('txChanged', { commandId: 'unrelated', status: 'executed' });
    emit('txChanged', { commandId: command.commandId, status: 'executed' });
    await expect.poll(() => [...stored.values()]).toEqual(['executed']);
    await restored.submit(command);
    restored.dispose();

    const reconnected = await authenticatedGateway();
    const windows = popups.length;
    await reconnected.submit(command);
    expect(popups).toHaveLength(windows);
    expect(prepareCount()).toBe(1);
  },
);

it.each(['endpoint', 'user', 'network', 'command'])(
  'isolates uncertain approvals when the %s changes',
  async (scope) => {
    const wallet = await authenticatedGateway();
    const command = { commandId: 'uncertain-ping', commands: [] };
    request.mockRejectedValueOnce(new TypeError('simulated dropped response'));
    await expect(wallet.submit(command)).rejects.toThrow('Check this transaction in your wallet’s activity');
    wallet.dispose();

    const other = gateway(scope === 'endpoint' ? rpc + '-other' : rpc);
    request.mockReturnValueOnce({ userUrl: loginUrl }).mockReturnValueOnce({
      ...status,
      session: { ...status.session, userId: scope === 'user' ? 'bob' : status.session.userId },
      network: { networkId: scope === 'network' ? 'second' : status.network.networkId },
    });
    await authenticate(other);
    const nextCommand = scope === 'command' ? { ...command, commandId: 'next-ping' } : command;
    const submitted = other.submit(nextCommand);
    await waitForApproval();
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
    const wallet = await authenticatedGateway();
    const command = { commandId: 'no-storage-ping', commands: [] };
    request.mockRejectedValueOnce(new TypeError('simulated dropped response'));
    await expect(wallet.submit(command)).rejects.toThrow('Check this transaction in your wallet’s activity');
    expect(prepareCount()).toBe(1);
    wallet.dispose();

    const restored = await authenticatedGateway();
    const lateFailure = vi.fn();
    await expect(restored.submit(command, lateFailure, true)).rejects.toThrow(
      'Check this transaction in your wallet’s activity',
    );
    expect(prepareCount()).toBe(1);
    emit('txChanged', { commandId: command.commandId, status: 'failed', error: { code: 4001, message: 'Declined' } });
    await expectLateRejection(lateFailure);
    const retried = restored.submit(command, undefined, true);
    await waitForApproval();
    emit('txChanged', { commandId: command.commandId, status: 'executed' });
    await retried;
    await restored.submit(command, undefined, true);
    expect(prepareCount()).toBe(2);
  } finally {
    storage.mockRestore();
  }
});

it('delivers a rejection received after the popup closes to the current command once', async () => {
  const wallet = await authenticatedGateway();
  const command = { commandId: 'dismissed-ping', commands: [] };
  const lateFailure = vi.fn();
  const submitted = wallet.submit(command, lateFailure);
  await waitForApproval();
  popups.at(-1)?.close();
  await expect(submitted).rejects.toThrow('Wallet window closed');
  const rejected = { commandId: command.commandId, status: 'failed', error: { code: 4001, message: 'User declined' } };
  emit('txChanged', rejected);
  emit('txChanged', rejected);
  await expectLateRejection(lateFailure);
  expect(stored.size).toBe(0);
  const next = wallet.submit(command);
  await expect.poll(prepareCount).toBe(2);
  emit('txChanged', { commandId: command.commandId, status: 'executed' });
  await next;
});

it.each(['open', 'closed'])('delivers an explicit RPC rejection once with the popup %s', async (state) => {
  const wallet = await authenticatedGateway();
  const command = { commandId: 'gateway-declined', commands: [] };
  const declined = { code: 4001, message: 'Declined in the wallet' };
  const reply = Promise.withResolvers<typeof declined>();
  fetchRpc.mockImplementationOnce(async (_url, init) => {
    if (typeof init.body !== 'string') throw new Error('Expected a serialized RPC request.');
    const { id } = JSON.parse(init.body) as { id: string };
    return Response.json({ jsonrpc: '2.0', id, error: await reply.promise });
  });
  const lateFailure = vi.fn();
  const submitted = wallet.submit(command, lateFailure);
  if (state === 'closed') {
    popups.at(-1)?.close();
    await expect(submitted).rejects.toThrow('Wallet window closed');
    reply.resolve(declined);
    await expectLateRejection(lateFailure, declined);
  } else {
    reply.resolve(declined);
    await expect(submitted).rejects.toMatchObject(declined);
    expect(lateFailure).not.toHaveBeenCalled();
  }
  expect(stored.size).toBe(0);
  const retried = wallet.submit(command);
  await waitForApproval();
  emit('txChanged', { commandId: command.commandId, status: 'executed' });
  await retried;
});

it.each(['before prepare', 'during prepare'])(
  'requires checking wallet activity after a stream gap %s',
  async (gap) => {
    const wallet = await authenticatedGateway();
    const command = { commandId: 'unconfirmed-ping', commands: [] };
    let reconnect: PromiseWithResolvers<Response> | undefined;
    if (gap === 'before prepare') {
      fetchRpc.mockImplementationOnce(() => {
        reconnect = Promise.withResolvers<Response>();
        return reconnect.promise;
      });
      events.enqueue(new TextEncoder().encode('retry: 1\n\n'));
      events.close();
      await expect.poll(() => reconnect).toBeDefined();
    }
    const approval = Promise.withResolvers<{ userUrl: string }>();
    if (gap === 'during prepare') request.mockReturnValueOnce(approval.promise);
    const submitted = wallet.submit(command);
    reconnect?.resolve(new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } }));
    const popup = popups.at(-1);
    if (gap === 'during prepare') {
      await interruptStream();
      approval.resolve({ userUrl: approvalUrl });
    }
    await expect.poll(() => popup?.location.href).toBe(approvalUrl);
    popup?.close();
    await expect(submitted).rejects.toThrow('Wallet window closed');

    await expect(wallet.submit(command)).rejects.toThrow('If it is pending, approve it there');
    expect(popups.at(-1)?.location.href).toBe('');
    expect(prepareCount()).toBe(1);
    wallet.dispose();
    const reconnected = await authenticatedGateway();
    const lateFailure = vi.fn();
    await expect(reconnected.submit(command, lateFailure)).rejects.toThrow(
      'Check this transaction in your wallet’s activity',
    );
    expect(prepareCount()).toBe(1);
    emit('txChanged', { commandId: command.commandId, status: 'failed', error: { code: 4001, message: 'Rejected' } });
    await expectLateRejection(lateFailure);
    const retried = reconnected.submit(command);
    await waitForApproval();
    expect(prepareCount()).toBe(2);
    emit('txChanged', { commandId: command.commandId, status: 'executed' });
    await retried;
  },
);
