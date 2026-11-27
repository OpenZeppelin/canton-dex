import { toJsonRpcError } from '@canton-network/core-rpc-errors';
import { HttpTransport } from '@canton-network/core-rpc-transport';
import { HttpUrl, WalletEvent, type SpliceMessageHandshake } from '@canton-network/core-types';
import {
  WalletJSONRPCRemoteDAppAPI,
  type RpcTypes,
  type TxChangedEvent,
} from '@canton-network/core-wallet-dapp-remote-rpc-client';
import { EventSource } from 'eventsource';
import {
  listAllocatedAccounts,
  readWalletSession,
  sha256Hex,
  transactionListener,
  walletReply,
  walletRequest,
  WalletNotifications,
  writeWalletSession,
  type PartyWallet,
  type WalletRpc,
} from './party-wallet.js';
import { isUserRejection } from './wallet.js';

const activityHelp =
  'Check this Ping in your wallet’s activity. If it is pending, approve it there. If it failed and the wallet cannot confirm that here, wait for the challenge to expire before linking again.';
const loginTimeoutMessage = 'The gateway login timed out. Connect the gateway again.';
const handshakeTimeoutMs = 30_000;
const handshakeIntervalMs = 300;
const popupCheckIntervalMs = 500;

function parseHttpUrl(value: string): URL | string {
  const parsed = HttpUrl.safeParse(value);
  if (!parsed.success) return 'Enter a complete HTTP or HTTPS gateway URL.';
  const url = new URL(parsed.data);
  const loopback =
    url.hostname === 'localhost' ||
    url.hostname.endsWith('.localhost') ||
    url.hostname === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (url.protocol === 'http:' && !loopback) {
    return 'Enter an HTTPS gateway URL, or use HTTP on localhost.';
  }
  if (url.username || url.password) return 'Remove the credentials from the gateway URL.';
  if (url.href.includes('#')) return 'Remove the fragment from the gateway URL.';
  return url;
}

function httpUrl(value: string) {
  const url = parseHttpUrl(value);
  if (typeof url === 'string') throw new Error(url);
  return url;
}

// Remote Gateway streams each notification as a JSON array of RPC arguments.
function notification(event: MessageEvent<string>): unknown {
  try {
    const value: unknown = JSON.parse(event.data);
    return Array.isArray(value) ? value[0] : value;
  } catch {
    return undefined;
  }
}

export function gatewayWallet(rpcUrl: string, referenceUrl?: string, pickerWindow?: Window): PartyWallet {
  const endpoint = parseHttpUrl(rpcUrl);
  if (typeof endpoint === 'string') {
    pickerWindow?.close();
    throw new Error(endpoint);
  }
  const configured = referenceUrl && parseHttpUrl(referenceUrl);
  const sameRoute =
    configured instanceof URL &&
    endpoint.pathname.replace(/\/$/, '') === configured.pathname.replace(/\/$/, '') &&
    endpoint.search === configured.search;
  const integratedCreation = sameRoute && endpoint.origin === configured.origin;
  const loopbackNames = ['localhost', '127.0.0.1', '[::1]'];
  const loopbackAlias =
    sameRoute &&
    loopbackNames.includes(endpoint.hostname) &&
    loopbackNames.includes(configured.hostname) &&
    endpoint.protocol === configured.protocol &&
    endpoint.port === configured.port;
  const lifetime = new AbortController();
  const notifications = new WalletNotifications(dispose);
  let popup: Window | null = pickerWindow ?? null;
  let login: URL | undefined;
  let stream: EventSource | undefined;
  let sessionToken: string | undefined;
  let approvalScope: string;
  let handshake: ReturnType<typeof setInterval> | undefined;
  let creationPopupCheck: ReturnType<typeof setInterval> | undefined;
  let active: AbortController | undefined;
  let receiveToken: ((token: string) => void) | undefined;
  let lastOutcome: Pick<TxChangedEvent, 'commandId' | 'status'> | undefined;
  let approval:
    | {
        commandId: string;
        url: Promise<URL> | undefined;
        receive: ReturnType<typeof transactionListener>;
        fail: (error: Error) => void;
        missedEvents: boolean;
      }
    | undefined;

  const rpc = (token = sessionToken): WalletRpc<RpcTypes> => {
    lifetime.signal.throwIfAborted();
    return new WalletJSONRPCRemoteDAppAPI(new HttpTransport(endpoint, token));
  };

  const approvalKey = (commandId: string) => 'canton-dex:gateway-approval:' + approvalScope + ':' + commandId;

  function recordOutcome(commandId: string, status: 'executed' | 'failed') {
    lastOutcome = { commandId, status };
    writeWalletSession(approvalKey(commandId), status === 'executed' ? 'executed' : null);
  }

  function reserve() {
    lifetime.signal.throwIfAborted();
    if (!popup || popup.closed) popup = window.open('', '_blank', 'popup,width=520,height=760');
    if (!popup) throw new Error('Allow pop-ups for this site to open your wallet.');
    popup.focus();
    return popup;
  }

  function closePopup() {
    clearInterval(handshake);
    clearInterval(creationPopupCheck);
    popup?.close();
    popup = null;
  }

  function navigate(win: Window, url: URL) {
    win.location.href = url.href;
    clearInterval(handshake);
    const deadline = Date.now() + handshakeTimeoutMs;
    const message: SpliceMessageHandshake = {
      type: WalletEvent.SPLICE_WALLET_BROADCAST_ORIGIN,
      origin: window.location.origin,
    };
    handshake = setInterval(() => {
      if (win.closed || Date.now() > deadline) clearInterval(handshake);
      else win.postMessage(message, url.origin);
    }, handshakeIntervalMs);
  }

  function openCreationForm(win: Window, loginUrl: URL) {
    navigate(win, new URL('../parties/add/', loginUrl));
    clearInterval(creationPopupCheck);
    creationPopupCheck = setInterval(() => {
      if (!win.closed) return;
      clearInterval(creationPopupCheck);
      notifications.accountsChanged();
    }, popupCheckIntervalMs);
  }

  function dispose() {
    if (lifetime.signal.aborted) return;
    lifetime.abort(new Error('The wallet disconnected. Connect again.'));
    active?.abort(lifetime.signal.reason);
    stream?.close();
    closePopup();
    notifications.status = undefined;
    sessionToken = undefined;
    approval = undefined;
  }

  window.addEventListener(
    'message',
    (event: MessageEvent<unknown>) => {
      if (!popup || event.source !== popup || event.origin !== login?.origin) return;
      const data = event.data;
      if (typeof data !== 'object' || !data || !('type' in data)) return;
      switch (data.type) {
        case WalletEvent.SPLICE_WALLET_BROADCAST_ORIGIN_ACK:
          clearInterval(handshake);
          break;
        case WalletEvent.SPLICE_WALLET_IDP_AUTH_SUCCESS:
          if (!('token' in data) || typeof data.token !== 'string' || !data.token) return;
          if (sessionToken && sessionToken !== data.token) notifications.disconnect();
          else receiveToken?.(data.token);
          break;
        case WalletEvent.SPLICE_WALLET_LOGOUT:
          notifications.disconnect();
          break;
      }
    },
    { signal: lifetime.signal },
  );
  window.addEventListener('pagehide', notifications.disconnect, { signal: lifetime.signal });
  window.addEventListener('focus', notifications.accountsChanged, { signal: lifetime.signal });

  // Reserve immediately while the click still grants permission to open a window.
  async function prompt<T>(
    start: (
      win: Window,
      signal: AbortSignal,
      resolve: (value: T) => void,
      reject: (error: Error) => void,
    ) => Promise<void>,
    timeoutMessage?: string,
  ) {
    if (active) throw new Error('Finish the current wallet request first.');
    const win = reserve();
    const operation = new AbortController();
    active = operation;
    const popupCheck = setInterval(() => {
      if (win.closed)
        operation.abort(new Error(approval ? 'Wallet window closed. ' + activityHelp : 'Wallet window closed.'));
    }, popupCheckIntervalMs);
    try {
      return await walletReply<T>(
        operation.signal,
        (signal, resolve, reject) => start(win, signal, resolve, reject),
        timeoutMessage,
      );
    } catch (error) {
      win.close();
      throw error;
    } finally {
      clearInterval(popupCheck);
      clearInterval(handshake);
      receiveToken = undefined;
      active = undefined;
    }
  }

  return {
    get requiresPrimary() {
      const provider = notifications.status?.provider;
      return integratedCreation || (provider?.id === 'remote-da' && provider.providerType === 'remote');
    },
    reserve() {
      closePopup();
      reserve();
    },
    release() {
      if (!active) closePopup();
    },
    async connect(creation) {
      const openForm = integratedCreation && creation?.openForm;
      const token = await prompt<string>(async (win, signal, resolve, reject) => {
        const result = await rpc().request({ method: 'connect' });
        signal.throwIfAborted();
        if (!result.userUrl) throw new Error('The gateway did not provide a login URL.');
        const target = httpUrl(result.userUrl);
        if (target.origin !== endpoint.origin && !(loopbackAlias && target.origin === configured.origin)) {
          throw new Error('This wallet uses a different login origin. Enter its canonical gateway URL.');
        }
        login = target;
        let firstToken: string | undefined;
        receiveToken = (token) => {
          // Gateway 1.15 announces login before redirecting, then announces again on the authenticated landing page.
          if (!openForm || firstToken === token) resolve(token);
          else if (firstToken) reject(new Error('The wallet account changed during login. Connect again.'));
          else firstToken = token;
        };
        navigate(win, login);
      }, loginTimeoutMessage);
      receiveToken = (nextToken) => {
        if (nextToken !== token) notifications.disconnect();
      };
      try {
        const status = await walletRequest(
          lifetime.signal,
          () => rpc(token).request({ method: 'status' }),
          loginTimeoutMessage,
        );
        lifetime.signal.throwIfAborted();
        if (!status.session) throw new Error('The wallet session is disconnected.');
        if (typeof status.session.userId !== 'string' || !status.session.userId.trim())
          throw new Error('The Gateway did not identify the signed-in wallet user.');
        if (integratedCreation && creation && status.session.userId !== creation.userId) {
          popup = null;
          dispose();
          throw new Error(
            'Sign out in the open Wallet Gateway window, then reconnect here with the Keycloak account you used for the venue.',
          );
        }
        const approvalEndpoint = new URL(endpoint);
        if (loopbackAlias) approvalEndpoint.hostname = configured.hostname;
        approvalEndpoint.pathname = approvalEndpoint.pathname.replace(/\/$/, '');
        approvalScope = await sha256Hex(
          JSON.stringify([approvalEndpoint.href, status.session.userId, status.network?.networkId]),
        );
        lifetime.signal.throwIfAborted();
        notifications.statusChanged(status);
        lifetime.signal.throwIfAborted();
        if (openForm) {
          if (!popup || popup.closed || !login) throw new Error('Wallet window closed.');
          openCreationForm(popup, login);
        } else closePopup();
        sessionToken = token;
      } finally {
        receiveToken = undefined;
      }
      const url = new URL(endpoint);
      url.pathname = url.pathname.replace(/\/?$/, '/events');
      stream = new EventSource(url, {
        fetch: (input, init) =>
          fetch(input, {
            ...init,
            redirect: 'error',
            headers: { ...init.headers, Authorization: 'Bearer ' + token },
          }),
      });
      stream.onerror = () => {
        if (approval) approval.missedEvents = true;
        if (stream?.readyState === EventSource.CLOSED) notifications.disconnect();
      };
      const options = { signal: lifetime.signal };
      stream.addEventListener('accountsChanged', notifications.accountsChanged, options);
      stream.addEventListener(
        'statusChanged',
        (event: MessageEvent<string>) => {
          notifications.statusChanged(notification(event));
        },
        options,
      );
      stream.addEventListener(
        'txChanged',
        (event: MessageEvent<string>) => {
          const transaction = notification(event) as Partial<TxChangedEvent> | null | undefined;
          if (typeof transaction?.commandId !== 'string' || typeof transaction.status !== 'string') {
            notifications.disconnect();
            return;
          }
          const key = approvalKey(transaction.commandId);
          if (
            (transaction.status === 'executed' || transaction.status === 'failed') &&
            (approval?.commandId === transaction.commandId || readWalletSession(key) === 'pending')
          ) {
            recordOutcome(transaction.commandId, transaction.status);
          }
          approval?.receive(transaction);
        },
        options,
      );
    },
    accounts() {
      return listAllocatedAccounts(
        lifetime.signal,
        () => rpc().request({ method: 'listAccounts' }),
        'The wallet did not return its accounts. Refresh accounts or reconnect the gateway.',
      );
    },
    ...(integratedCreation && {
      create() {
        if (!login || !notifications.status) throw new Error('Connect the wallet first.');
        openCreationForm(reserve(), login);
      },
    }),
    async submit(params, onLateFailure, resuming) {
      if (!notifications.status) throw new Error('Connect the wallet first.');
      const key = approvalKey(params.commandId);
      const priorOutcome = lastOutcome?.commandId === params.commandId ? lastOutcome.status : undefined;
      if (priorOutcome === 'executed' || readWalletSession(key) === 'executed') return;
      await prompt<undefined>(async (win, signal, resolve, reject) => {
        const fail = (error: Error) => {
          approval = undefined;
          if (signal.aborted) onLateFailure?.(error);
          else reject(error);
        };
        const receive = transactionListener(
          params.commandId,
          () => {
            approval = undefined;
            resolve(undefined);
          },
          fail,
        );
        // Gateway 1.15 allocates a new transaction ID on every prepare, even with the same command ID.
        if (approval?.commandId === params.commandId) {
          approval.receive = receive;
          approval.fail = fail;
          if (approval.missedEvents) {
            throw new Error('The Gateway did not report an outcome. ' + activityHelp);
          }
        } else {
          approval = {
            commandId: params.commandId,
            url: undefined,
            receive,
            fail,
            missedEvents: stream?.readyState !== EventSource.OPEN,
          };
          if (!readWalletSession(key)) {
            // Only the command marker survives reload; the approval URL and credentials stay in this session.
            const saved = writeWalletSession(key, 'pending');
            if (saved || !resuming || priorOutcome === 'failed') {
              lastOutcome = undefined;
              approval.url = rpc()
                .request({ method: 'prepareExecute', params })
                .then((result) => {
                  const target = httpUrl(result.userUrl);
                  if (target.origin !== login?.origin)
                    throw new Error('The wallet returned an approval URL outside its login origin.');
                  return target;
                });
            }
          }
        }
        const pending = approval;
        if (!pending.url) throw new Error('The Gateway approval URL is unavailable. ' + activityHelp);
        const target = await pending.url.catch((error: unknown) => {
          if (isUserRejection(error)) {
            if (approval === pending) {
              recordOutcome(params.commandId, 'failed');
              pending.fail(toJsonRpcError(error));
            }
            throw error;
          }
          pending.url = undefined;
          throw new Error('The Gateway did not return an approval URL. ' + activityHelp, { cause: error });
        });
        signal.throwIfAborted();
        if (approval === pending) navigate(win, target);
      });
    },
    subscribe: notifications.subscribe,
    dispose,
  };
}
