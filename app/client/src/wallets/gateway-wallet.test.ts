import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createGatewayWallet } from './gateway-wallet.js';
import { createPing } from '../test-support.js';

const wallets: ReturnType<typeof createGatewayWallet>[] = [];
function createGateway(endpoint: string, reference?: string, pickerWindow?: Window) {
  const wallet = createGatewayWallet(endpoint, reference, pickerWindow);
  wallets.push(wallet);
  return wallet;
}

const rpc = 'https://gateway.example/api/v0/dapp';
it.each([rpc, 'http://localhost:8080/api', 'http://127.0.0.1/api', 'http://[::1]/api'])(
  'accepts the HTTPS or local HTTP gateway URL %s',
  (url) => {
    expect(() => createGateway(url)).not.toThrow();
  },
);

it.each([
  'invalid',
  'ftp://localhost/api',
  'http://remote.example',
  'http://user@localhost',
  'https://:password@wallet.example',
  rpc + '#',
  'http://localhost/api#fragment',
])('rejects the unsafe gateway URL %s', (url) => {
  expect(() => createGatewayWallet(url)).toThrow(/gateway URL/);
});

it('compares the configured creation endpoint without changing its query', () => {
  const reference = rpc + '?tenant=venue/';
  expect(createGateway(rpc + '/?tenant=venue/', reference)).toHaveProperty('openCreation');
  expect(createGateway(rpc + '?tenant=venue', reference)).not.toHaveProperty('openCreation');
});

it('treats an invalid demo URL as an unconfigured creation endpoint', () => {
  expect(createGateway(rpc, 'bad default')).not.toHaveProperty('openCreation');
});

it('offers reconnecting when the gateway login times out', async () => {
  vi.useFakeTimers();
  try {
    const login = createGateway(rpc).connect();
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

function sendMessage(source: Popup | null, origin: string, data: unknown) {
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

async function openLogin(wallet: ReturnType<typeof createGateway>, login = loginUrl) {
  const connected = wallet.connect();
  const popup = popups.at(-1);
  if (!popup) throw new Error('The login window must open synchronously.');
  await expect.poll(() => popup.location.href).toBe(login);
  return { popup, connected };
}

const createTokenMessage = (token: string) => ({ type: 'SPLICE_WALLET_IDP_AUTH_SUCCESS', token });
async function authenticate(wallet: ReturnType<typeof createGateway>) {
  const { popup, connected } = await openLogin(wallet);
  sendMessage(popup, ui, createTokenMessage('session-a'));
  await connected;
  return popup;
}

async function createAuthenticatedGateway(endpoint = rpc) {
  const wallet = createGateway(endpoint);
  await authenticate(wallet);
  return wallet;
}

it('disconnects the wallet and closes its authenticated stream when the network goes offline', async () => {
  const wallet = await createAuthenticatedGateway();
  const changed = vi.fn();
  const disconnected = vi.fn();
  const unsubscribe = wallet.subscribe(changed, disconnected);
  expect(await wallet.listAccounts()).toEqual([expect.objectContaining({ primary: true })]);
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
  const other = createGateway('https://other.example/api/v0/dapp');
  const connection = other.connect();
  expect(new Headers(fetchRpc.mock.calls.at(-1)?.[1].headers).has('Authorization')).toBe(false);
  other.dispose();
  await expect(connection).rejects.toThrow();
});

it('preserves the newer subscription when the old observer unsubscribes', async () => {
  const wallet = await createAuthenticatedGateway();
  const oldChanged = vi.fn();
  const unsubscribeOld = wallet.subscribe(oldChanged, vi.fn());
  const changed = vi.fn();
  const unsubscribe = wallet.subscribe(changed, vi.fn());
  unsubscribeOld();
  browser.dispatchEvent(new Event('focus'));
  expect(oldChanged).not.toHaveBeenCalled();
  expect(changed).toHaveBeenCalledOnce();
  unsubscribe();
  wallet.dispose();
});

it('requires the signed-in user before restoring Gateway approvals', async () => {
  request.mockReturnValueOnce({ userUrl: loginUrl }).mockReturnValueOnce({
    ...status,
    session: { accessToken: 'session-a' },
  });
  await expect(authenticate(createGateway(rpc))).rejects.toThrow('did not identify the signed-in wallet user');
  expect(prepareCount()).toBe(0);
});

it('notifies the wizard when the page leaves so a restored page can reconnect', async () => {
  const wallet = await createAuthenticatedGateway();
  const changed = vi.fn();
  const disconnected = vi.fn();
  wallet.subscribe(changed, disconnected);

  browser.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
  expect(disconnected).toHaveBeenCalledOnce();
  expect(streamSignal?.aborted).toBe(true);
  browser.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  browser.dispatchEvent(new Event('focus'));
  expect(changed).not.toHaveBeenCalled();

  const next = await createAuthenticatedGateway();
  expect(await next.listAccounts()).toEqual([expect.objectContaining({ primary: true })]);
});

it.each([
  ['statusChanged', '{'],
  ['txChanged', '{'],
  ['txChanged', '[]'],
])('ends a pending approval when %s contains an unreadable event (%s)', async (event, data) => {
  const wallet = await createAuthenticatedGateway();
  const disconnected = vi.fn();
  wallet.subscribe(vi.fn(), disconnected);
  const submitted = wallet.approvePing(createPing('ping'));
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
  expect(() => createGateway('bad URL', rpc, invalid as unknown as Window)).toThrow('complete HTTP');
  expect(invalid.closed).toBe(true);

  const picker = new Popup();
  const wallet = createGateway(rpc, rpc, picker as unknown as Window);
  const connected = wallet.connect();
  await expect.poll(() => picker.location.href).toBe(loginUrl);
  expect(browser.open).not.toHaveBeenCalled();
  sendMessage(new Popup(), ui, createTokenMessage('wrong-window'));
  sendMessage(picker, ui, createTokenMessage('session-a'));
  await connected;
  expect(picker.closed).toBe(true);
  wallet.openCreation?.();
  expect(browser.open).toHaveBeenCalledOnce();
});

it('opens the official creation route in the picker, then refreshes the authenticated accounts when the trader returns', async () => {
  const picker = new Popup();
  const wallet = createGateway(rpc, rpc, picker as unknown as Window);
  const verified = Promise.withResolvers<typeof status>();
  request.mockReturnValueOnce({ userUrl: loginUrl }).mockReturnValueOnce(verified.promise);
  const connecting = wallet.connect({ userId: 'alice', openForm: true });
  await expect.poll(() => picker.location.href).toBe(loginUrl);
  sendMessage(picker, ui, createTokenMessage('session-a'));
  picker.location.href = ui + '/gateway/parties/';
  sendMessage(picker, ui, createTokenMessage('session-a'));
  await vi.waitFor(() => {
    expect(request).toHaveBeenCalledWith('status');
  });
  expect(picker.location.href).toBe(ui + '/gateway/parties/');
  await expect(wallet.listAccounts()).rejects.toThrow('Connect the wallet first');
  expect(request).not.toHaveBeenCalledWith('listAccounts');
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
  expect(await wallet.listAccounts()).toEqual([
    expect.objectContaining({ partyId: 'alice::fingerprint', primary: true }),
  ]);
  expect(new Headers(fetchRpc.mock.calls.at(-1)?.[1].headers).get('Authorization')).toBe('Bearer session-a');
  expect(browser.open).not.toHaveBeenCalled();
});

it('leaves a mismatched account open only for sign-out and drops its token and subsequent popup messages', async () => {
  const picker = new Popup();
  const wallet = createGateway(rpc, rpc, picker as unknown as Window);
  const connecting = wallet.connect({ userId: 'bob', openForm: true });
  await expect.poll(() => picker.location.href).toBe(loginUrl);
  sendMessage(picker, ui, createTokenMessage('session-a'));
  picker.location.href = ui + '/gateway/parties/';
  sendMessage(picker, ui, createTokenMessage('session-a'));
  await expect(connecting).rejects.toThrow('Sign out in the open Wallet Gateway window');
  expect(picker.location.href).toBe(ui + '/gateway/parties/');
  expect(picker.closed).toBe(false);
  const changed = vi.fn();
  const disconnected = vi.fn();
  wallet.subscribe(changed, disconnected);
  sendMessage(picker, ui, createTokenMessage('another-token'));
  sendMessage(picker, ui, { type: 'SPLICE_WALLET_LOGOUT' });
  expect(changed).not.toHaveBeenCalled();
  expect(disconnected).not.toHaveBeenCalled();
  await expect(wallet.listAccounts()).rejects.toThrow('The wallet disconnected');
  expect(request.mock.calls).toEqual([['connect'], ['status']]);
  wallet.dispose();
  expect(picker.closed).toBe(false);
});

it('discards the connection if the account changes while Gateway checks the session', async () => {
  const verified = Promise.withResolvers<typeof status>();
  request.mockReturnValueOnce({ userUrl: loginUrl }).mockReturnValueOnce(verified.promise);
  const wallet = createGateway(rpc);
  const { popup, connected } = await openLogin(wallet);
  sendMessage(popup, ui, createTokenMessage('session-a'));
  await vi.waitFor(() => {
    expect(request).toHaveBeenCalledWith('status');
  });
  sendMessage(popup, ui, createTokenMessage('session-b'));
  await expect(connected).rejects.toThrow('The wallet disconnected');
  verified.resolve(status);
  expect(popup.closed).toBe(true);
  await expect(wallet.listAccounts()).rejects.toThrow('The wallet disconnected');
});

const expired = 'Your wallet session expired. Connect again.';
const createUnauthorizedResponse = () => Promise.resolve(new Response('', { status: 401, statusText: 'Unauthorized' }));
const getLastAuthorization = () => new Headers(fetchRpc.mock.calls.at(-1)?.[1].headers).get('Authorization');

it('ends the session with its reason when the Gateway stops accepting the token', async () => {
  const wallet = await createAuthenticatedGateway();
  const disconnected = vi.fn();
  wallet.subscribe(vi.fn(), disconnected);
  fetchRpc.mockImplementationOnce(createUnauthorizedResponse);
  await expect(wallet.listAccounts()).rejects.toThrow(expired);
  expect(disconnected).toHaveBeenCalledExactlyOnceWith(expired);
  expect(streamSignal?.aborted).toBe(true);
  await expect(wallet.listAccounts()).rejects.toThrow(expired);
});

it('reports an expired session when the Gateway rejects the event stream', async () => {
  const wallet = await createAuthenticatedGateway();
  const disconnected = vi.fn();
  wallet.subscribe(vi.fn(), disconnected);
  fetchRpc.mockImplementationOnce(createUnauthorizedResponse);
  events.enqueue(new TextEncoder().encode('retry: 1\n\n'));
  events.close();
  await vi.waitFor(() => {
    expect(disconnected).toHaveBeenCalledExactlyOnceWith(expired);
  });
});

it('forgets a command the Gateway refused for an expired session so the next login can approve it', async () => {
  const wallet = await createAuthenticatedGateway();
  const disconnected = vi.fn();
  wallet.subscribe(vi.fn(), disconnected);
  const command = createPing('expired-session-ping');
  fetchRpc.mockImplementationOnce(createUnauthorizedResponse);
  await expect(wallet.approvePing(command)).rejects.toMatchObject({ outcome: 'not-submitted', message: expired });
  expect(disconnected).toHaveBeenCalledExactlyOnceWith(expired);
  expect(stored.size).toBe(0);
  expect(popups.at(-1)?.closed).toBe(true);

  const next = await createAuthenticatedGateway();
  const approved = next.approvePing(command);
  await waitForApproval();
  emit('txChanged', { commandId: command.preparationId, status: 'executed' });
  await approved;
  expect(prepareCount()).toBe(1);
});

it('reports a refused preparation even when the popup already closed', async () => {
  const wallet = await createAuthenticatedGateway();
  const response = Promise.withResolvers<Response>();
  fetchRpc.mockReturnValueOnce(response.promise);
  const lateFailure = vi.fn();
  const approval = wallet.approvePing(createPing('late-refusal'), lateFailure);
  popups.at(-1)?.close();
  await expect(approval).rejects.toThrow('Wallet window closed');
  response.resolve(createUnauthorizedResponse());
  await vi.waitFor(() => {
    expect(lateFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: 'not-submitted' }));
  });
  expect(stored.size).toBe(0);
});

it('keeps the session when the Gateway window renews the token for the same wallet user', async () => {
  const wallet = await createAuthenticatedGateway();
  const disconnected = vi.fn();
  wallet.subscribe(vi.fn(), disconnected);
  const command = createPing('renewed-session-ping');
  const submitted = wallet.approvePing(command);
  await waitForApproval();
  sendMessage(popups.at(-1) ?? null, ui, createTokenMessage('session-b'));
  await vi.waitFor(async () => {
    await wallet.listAccounts();
    expect(getLastAuthorization()).toBe('Bearer session-b');
  });
  emit('txChanged', { commandId: command.preparationId, status: 'executed' });
  await submitted;
  await interruptStream();
  expect(getLastAuthorization()).toBe('Bearer session-b');
  expect(disconnected).not.toHaveBeenCalled();
});

it.each([
  ['another wallet user', () => ({ ...status, session: { ...status.session, userId: 'bob' } })],
  ['another network', () => ({ ...status, network: { networkId: 'second' } })],
  [
    'a session it cannot verify',
    () => {
      throw new TypeError('simulated dropped response');
    },
  ],
])('ends the session when the Gateway window signs in to %s', async (_, renewed) => {
  const wallet = await createAuthenticatedGateway();
  const disconnected = vi.fn();
  wallet.subscribe(vi.fn(), disconnected);
  const submitted = wallet.approvePing(createPing('other-session-ping'));
  await waitForApproval();
  const interrupted = expect(submitted).rejects.toThrow('The wallet disconnected');
  request.mockImplementationOnce(renewed);
  sendMessage(popups.at(-1) ?? null, ui, createTokenMessage('session-b'));
  await interrupted;
  expect(disconnected).toHaveBeenCalledOnce();
  expect(popups.at(-1)?.closed).toBe(true);
  expect(getLastAuthorization()).toBe('Bearer session-b');
});

it('rejects a third-party login URL before navigation and never sends its token', async () => {
  request.mockReturnValue({ userUrl: 'https://another-wallet.example/login/' });
  await expect(createGateway(rpc).connect()).rejects.toThrow('Enter its canonical gateway URL');
  const popup = popups.at(-1) ?? null;
  expect(popup?.location.href).toBe('');
  sendMessage(popup, 'https://another-wallet.example', createTokenMessage('different-session'));
  expect(request).toHaveBeenCalledExactlyOnceWith('connect');
});

const demo = 'http://localhost:8030';
/** The configured gateway answers on `demo`, and logs in there too. */
function mockDemoGateway() {
  request.mockImplementation((method) =>
    method === 'connect'
      ? { userUrl: demo + '/login/' }
      : { ...status, provider: { id: 'remote-da', providerType: 'remote' } },
  );
  return demo + '/api?demo=1';
}

it('recognizes a configured loopback alias for login and primary-account checks', async () => {
  const endpoint = 'http://127.0.0.1:8030/api?demo=1';
  const reference = mockDemoGateway();
  const wallet = createGateway(endpoint, reference);
  const { popup, connected } = await openLogin(wallet, demo + '/login/');
  sendMessage(new Popup(), demo, createTokenMessage('wrong-window'));
  sendMessage(popup, new URL(endpoint).origin, createTokenMessage('wrong-origin'));
  sendMessage(popup, demo, createTokenMessage('session-a'));
  await connected;
  expect(popup.closed).toBe(true);
  expect(wallet.requiresPrimary).toBe(true);
  expect(wallet).not.toHaveProperty('openCreation');
  const sse = fetchRpc.mock.calls.at(-1);
  expect(String(sse?.[0])).toBe('http://127.0.0.1:8030/api/events?demo=1');
  expect(new Headers(sse?.[1].headers).get('Authorization')).toBe('Bearer session-a');
});

it.each([
  ['another port', 'http://127.0.0.1:8031/api?demo=1'],
  ['another path', 'http://127.0.0.1:8030/other?demo=1'],
  ['another query', 'http://127.0.0.1:8030/api?demo=2'],
])('does not take a loopback URL with %s for the configured gateway', async (_case, other) => {
  const untrusted = createGateway(other, mockDemoGateway());
  await expect(untrusted.connect()).rejects.toThrow('Enter its canonical gateway URL');
});

it('opens the reference creation page and waits for the matching Ping execution', async () => {
  const wallet = createGateway(rpc, rpc + '/');
  const login = await authenticate(wallet);
  wallet.openCreation?.();
  const creation = popups[1];
  expect(creation?.location.href).toBe(ui + '/gateway/parties/add/');
  // The OAuth callback finishes its own redirect after notifying the dApp.
  login.location.href = ui + '/gateway/parties/';
  sendMessage(login, ui, { type: 'SPLICE_WALLET_LOGOUT' });
  expect(creation?.location.href).toBe(ui + '/gateway/parties/add/');
  wallet.reserve?.();
  expect(creation?.closed).toBe(true);
  const approval = popups[2];
  const submitted = wallet.approvePing(createPing('ping'));
  await expect.poll(() => approval?.location.href).toBe(approvalUrl);
  emit('txChanged', { commandId: 'other', status: 'failed' });
  emit('txChanged', { commandId: 'ping', status: 'executed' });
  await submitted;
  wallet.release?.();
  expect(approval?.closed).toBe(true);
});

it('reopens a dismissed approval without preparing another transaction for the same challenge', async () => {
  const wallet = await createAuthenticatedGateway();
  await interruptStream(); // A gap before this transaction does not affect its recovery.
  const command = createPing('same-ping');
  const submitted = wallet.approvePing(command);
  const popup = popups.at(-1);
  await expect.poll(() => popup?.location.href).toBe(approvalUrl);
  popup?.close();
  await expect(submitted).rejects.toThrow('Check this transaction in your wallet’s activity');

  const lateFailure = vi.fn();
  const reopened = wallet.approvePing(command, lateFailure);
  await waitForApproval();
  expect(prepareCount()).toBe(1);
  emit('txChanged', { commandId: command.preparationId, status: 'failed', error: { code: 4001, message: 'Rejected' } });
  await expect(reopened).rejects.toMatchObject({ code: 4001 });
  expect(lateFailure).not.toHaveBeenCalled();

  const next = wallet.approvePing(command);
  expect(prepareCount()).toBe(2);
  emit('txChanged', { commandId: command.preparationId, status: 'executed' });
  await next;
});

it.each(['response lost', 'invalid URL', 'foreign URL'])(
  'keeps a single approval when the Gateway returns %s',
  async (outcome) => {
    const wallet = await createAuthenticatedGateway();
    const command = createPing('one-ping');
    request.mockImplementationOnce(() => {
      if (outcome === 'response lost') throw new TypeError('simulated dropped response');
      return { userUrl: outcome === 'invalid URL' ? 'invalid' : 'https://other.example/approval' };
    });
    await expect(wallet.approvePing(command)).rejects.toThrow('Check this transaction in your wallet’s activity');
    await expect(wallet.approvePing(command)).rejects.toThrow('Check this transaction in your wallet’s activity');
    expect(prepareCount()).toBe(1);
    expect([...stored]).toEqual([
      [expect.stringMatching(/^canton-dex:gateway-approval:[a-f0-9]{64}:one-ping$/), 'pending'],
    ]);
    wallet.dispose();

    const restored = await createAuthenticatedGateway(rpc + '/');
    await expect(restored.approvePing(command)).rejects.toThrow('Check this transaction in your wallet’s activity');
    emit('txChanged', { commandId: 'unrelated', status: 'executed' });
    emit('txChanged', { commandId: command.preparationId, status: 'executed' });
    await expect.poll(() => [...stored.values()]).toEqual(['executed']);
    await restored.approvePing(command);
    restored.dispose();

    const reconnected = await createAuthenticatedGateway();
    const windows = popups.length;
    await reconnected.approvePing(command);
    expect(popups).toHaveLength(windows);
    expect(prepareCount()).toBe(1);
  },
);

async function leavePendingApproval() {
  const wallet = await createAuthenticatedGateway();
  const command = createPing('pending');
  const submitted = wallet.approvePing(command);
  await waitForApproval();
  wallet.dispose();
  await expect(submitted).rejects.toThrow('The wallet disconnected');
  return command;
}

it('reports a matching rejection after reconnect and replays it until a fresh approval starts', async () => {
  const command = await leavePendingApproval();
  const commandId = command.preparationId;
  const restored = await createAuthenticatedGateway();
  const onRejected = vi.fn();
  const unrelated = vi.fn();
  restored.watchRejection?.(commandId, onRejected);
  restored.watchRejection?.('other', unrelated);
  const rejection = { commandId, status: 'failed', error: { code: 4001, message: 'Rejected' } };
  emit('txChanged', { ...rejection, commandId: 'other' });
  emit('txChanged', rejection);
  emit('txChanged', rejection);
  await vi.waitFor(() => {
    expect(onRejected).toHaveBeenCalledOnce();
  });
  expect(unrelated).not.toHaveBeenCalled();
  expect(prepareCount()).toBe(1);
  restored.dispose();

  const reconnected = await createAuthenticatedGateway();
  const replayed = vi.fn();
  reconnected.watchRejection?.(commandId, replayed);
  expect(replayed).toHaveBeenCalledOnce();
  const retried = reconnected.approvePing(command, undefined, true);
  await waitForApproval();
  expect(prepareCount()).toBe(2);
  reconnected.watchRejection?.(commandId, replayed);
  emit('txChanged', { commandId, status: 'executed' });
  await retried;
  expect(replayed).toHaveBeenCalledOnce();
});

it.each([
  ['execution', { status: 'executed' }],
  ['a ledger failure', { status: 'failed', error: { code: -32003, message: 'Rejected' } }],
])('does not report %s as a user rejection after reconnect', async (_reason, outcome) => {
  const { preparationId: commandId } = await leavePendingApproval();
  const restored = await createAuthenticatedGateway();
  const onRejected = vi.fn();
  const onFailed = vi.fn();
  restored.watchRejection?.(commandId, onRejected, onFailed);
  emit('txChanged', { commandId, ...outcome });
  await expect.poll(() => [...stored.values()]).not.toContain('pending');
  restored.watchRejection?.(commandId, onRejected, onFailed);
  expect(onRejected).not.toHaveBeenCalled();
  expect(onFailed).toHaveBeenCalledTimes(outcome.status === 'failed' ? 2 : 0);
});

it('does not discard the first attempt when a retry is declined after reconnecting', async () => {
  const wallet = await createAuthenticatedGateway();
  const command = createPing('retry');
  const commandId = command.preparationId;
  const approval = wallet.approvePing(command);
  await waitForApproval();
  emit('txChanged', { commandId, status: 'failed' });
  await expect(approval).rejects.toMatchObject({ outcome: 'failed' });
  const retry = wallet.approvePing(command);
  await waitForApproval();
  wallet.dispose();
  await expect(retry).rejects.toThrow('disconnected');
  const restored = await createAuthenticatedGateway();
  const rejected = vi.fn();
  const failed = vi.fn();
  restored.watchRejection?.(commandId, rejected, failed);
  emit('txChanged', { commandId, status: 'failed', error: { code: 4001, message: 'Rejected' } });
  await vi.waitFor(() => {
    expect(failed).toHaveBeenCalledOnce();
  });
  expect(rejected).not.toHaveBeenCalled();
});

it.each(['endpoint', 'user', 'network', 'command'])(
  'isolates uncertain approvals when the %s changes',
  async (scope) => {
    const wallet = await createAuthenticatedGateway();
    const command = createPing('uncertain-ping');
    request.mockRejectedValueOnce(new TypeError('simulated dropped response'));
    await expect(wallet.approvePing(command)).rejects.toThrow('Check this transaction in your wallet’s activity');
    wallet.dispose();

    const other = createGateway(scope === 'endpoint' ? rpc + '-other' : rpc);
    request.mockReturnValueOnce({ userUrl: loginUrl }).mockReturnValueOnce({
      ...status,
      session: { ...status.session, userId: scope === 'user' ? 'bob' : status.session.userId },
      network: { networkId: scope === 'network' ? 'second' : status.network.networkId },
    });
    await authenticate(other);
    const nextCommand = scope === 'command' ? { ...command, preparationId: 'next-ping' } : command;
    const submitted = other.approvePing(nextCommand);
    await waitForApproval();
    emit('txChanged', { commandId: nextCommand.preparationId, status: 'executed' });
    await submitted;
    expect(prepareCount()).toBe(2);
    expect([...stored.values()].toSorted()).toEqual(['executed', 'pending']);
  },
);

it('allows the first approval without session storage and resumes an uncertain command without preparing it again', async () => {
  const storage = vi.spyOn(browser.sessionStorage, 'setItem').mockImplementation(() => {
    throw new Error('Storage unavailable');
  });
  try {
    const wallet = await createAuthenticatedGateway();
    const command = createPing('no-storage-ping');
    request.mockRejectedValueOnce(new TypeError('simulated dropped response'));
    await expect(wallet.approvePing(command)).rejects.toThrow('Check this transaction in your wallet’s activity');
    expect(prepareCount()).toBe(1);
    wallet.dispose();

    const restored = await createAuthenticatedGateway();
    const lateFailure = vi.fn();
    await expect(restored.approvePing(command, lateFailure, true)).rejects.toThrow(
      'Check this transaction in your wallet’s activity',
    );
    expect(prepareCount()).toBe(1);
    emit('txChanged', {
      commandId: command.preparationId,
      status: 'failed',
      error: { code: 4001, message: 'Declined' },
    });
    await expectLateRejection(lateFailure);
    const retried = restored.approvePing(command, undefined, true);
    await waitForApproval();
    emit('txChanged', { commandId: command.preparationId, status: 'executed' });
    await retried;
    await restored.approvePing(command, undefined, true);
    expect(prepareCount()).toBe(2);
  } finally {
    storage.mockRestore();
  }
});

it('delivers a rejection received after the popup closes to the current command once', async () => {
  const wallet = await createAuthenticatedGateway();
  const command = createPing('dismissed-ping');
  const lateFailure = vi.fn();
  const submitted = wallet.approvePing(command, lateFailure);
  await waitForApproval();
  popups.at(-1)?.close();
  await expect(submitted).rejects.toThrow('Wallet window closed');
  const rejected = {
    commandId: command.preparationId,
    status: 'failed',
    error: { code: 4001, message: 'User declined' },
  };
  emit('txChanged', rejected);
  emit('txChanged', rejected);
  await expectLateRejection(lateFailure);
  expect(stored.size).toBe(0);
  const next = wallet.approvePing(command);
  await expect.poll(prepareCount).toBe(2);
  emit('txChanged', { commandId: command.preparationId, status: 'executed' });
  await next;
});

it.each(['open', 'closed'])('delivers an explicit RPC rejection once with the popup %s', async (state) => {
  const wallet = await createAuthenticatedGateway();
  const command = createPing('gateway-declined');
  const declined = { code: 4001, message: 'Declined in the wallet' };
  const reply = Promise.withResolvers<typeof declined>();
  fetchRpc.mockImplementationOnce(async (_url, init) => {
    if (typeof init.body !== 'string') throw new Error('Expected a serialized RPC request.');
    const { id } = JSON.parse(init.body) as { id: string };
    return Response.json({ jsonrpc: '2.0', id, error: await reply.promise });
  });
  const lateFailure = vi.fn();
  const submitted = wallet.approvePing(command, lateFailure);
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
  const retried = wallet.approvePing(command);
  await waitForApproval();
  emit('txChanged', { commandId: command.preparationId, status: 'executed' });
  await retried;
});

it.each(['before prepare', 'during prepare'])(
  'requires checking wallet activity after a stream gap %s',
  async (gap) => {
    const wallet = await createAuthenticatedGateway();
    const command = createPing('unconfirmed-ping');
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
    const submitted = wallet.approvePing(command);
    reconnect?.resolve(new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } }));
    const popup = popups.at(-1);
    if (gap === 'during prepare') {
      await interruptStream();
      approval.resolve({ userUrl: approvalUrl });
    }
    await expect.poll(() => popup?.location.href).toBe(approvalUrl);
    popup?.close();
    await expect(submitted).rejects.toThrow('Wallet window closed');

    await expect(wallet.approvePing(command)).rejects.toThrow('If it is pending, approve it there');
    expect(popups.at(-1)?.location.href).toBe('');
    expect(prepareCount()).toBe(1);
    wallet.dispose();
    const reconnected = await createAuthenticatedGateway();
    const lateFailure = vi.fn();
    await expect(reconnected.approvePing(command, lateFailure)).rejects.toThrow(
      'Check this transaction in your wallet’s activity',
    );
    expect(prepareCount()).toBe(1);
    emit('txChanged', {
      commandId: command.preparationId,
      status: 'failed',
      error: { code: 4001, message: 'Rejected' },
    });
    await expectLateRejection(lateFailure);
    const retried = reconnected.approvePing(command);
    await waitForApproval();
    expect(prepareCount()).toBe(2);
    emit('txChanged', { commandId: command.preparationId, status: 'executed' });
    await retried;
  },
);
