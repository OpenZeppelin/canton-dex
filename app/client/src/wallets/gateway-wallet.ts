import { bytesToHex } from '@canton-dex/shared/bytes';
import { toJsonRpcError } from '@canton-network/core-rpc-errors';
import { HttpTransport } from '@canton-network/core-rpc-transport';
import { HttpUrl, WalletEvent, type SpliceMessageHandshake } from '@canton-network/core-types';
import { WalletJSONRPCRemoteDAppAPI, type TxChangedEvent } from '@canton-network/core-wallet-dapp-remote-rpc-client';
import { EventSource } from 'eventsource';
import {
  isWalletConnected,
  listAllocatedAccounts,
  createLedgerReader,
  createPingCommands,
  createApprovalReply,
  sessionExpiredMessage,
  waitForWalletReply,
  sendWalletRequest,
  walletDisconnectedMessage,
  WalletNotifications,
  walletWindowClosedMessage,
  type Cip103Wallet,
  type WalletReply,
} from './cip103-wallet.js';

import { ApprovalFailure, isUnauthorized, isUserRejection } from './wallet-errors.js';
import { loadWalletSession, saveWalletSession } from './helpers.js';

const activityHelpMessage = 'Check this transaction in your wallet’s activity. If it is pending, approve it there.';
const loginTimeoutMessage = 'The gateway login timed out. Connect the gateway again.';
const notConnectedMessage = 'Connect the wallet first.';
/** The provider ID the reference Wallet Gateway reports in its status. */
const referenceGatewayProviderId = 'remote-da';
const handshakeTimeoutMs = 30_000;
const handshakeIntervalMs = 300;
const popupCheckIntervalMs = 500;

type ParsedUrl = { outcome: 'valid'; url: URL } | { outcome: 'invalid'; problem: string };

function parseHttpUrl(value: string): ParsedUrl {
  const parsed = HttpUrl.safeParse(value);
  if (!parsed.success) return { outcome: 'invalid', problem: 'Enter a complete HTTP or HTTPS gateway URL.' };
  const url = new URL(parsed.data);
  const loopback =
    url.hostname === 'localhost' ||
    url.hostname.endsWith('.localhost') ||
    url.hostname === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (url.protocol === 'http:' && !loopback) {
    return { outcome: 'invalid', problem: 'Enter an HTTPS gateway URL, or use HTTP on localhost.' };
  }
  if (url.username || url.password) {
    return { outcome: 'invalid', problem: 'Remove the credentials from the gateway URL.' };
  }
  if (url.href.includes('#')) return { outcome: 'invalid', problem: 'Remove the fragment from the gateway URL.' };
  return { outcome: 'valid', url };
}

function requireHttpUrl(value: string) {
  const parsed = parseHttpUrl(value);
  if (parsed.outcome === 'invalid') throw new Error(parsed.problem);
  return parsed.url;
}

// Remote Gateway streams each notification as a JSON array of RPC arguments.
function createGatewayListener(receive: (value: unknown) => void) {
  return (event: MessageEvent<string>) => {
    let value: unknown;
    try {
      value = JSON.parse(event.data);
    } catch {
      receive(undefined);
      return;
    }
    receive(Array.isArray(value) ? value[0] : value);
  };
}

export function createGatewayWallet(rpcUrl: string, referenceUrl?: string, pickerWindow?: Window): Cip103Wallet {
  const parsedEndpoint = parseHttpUrl(rpcUrl);
  if (parsedEndpoint.outcome === 'invalid') {
    pickerWindow?.close();
    throw new Error(parsedEndpoint.problem);
  }
  const endpoint = parsedEndpoint.url;
  const reference = referenceUrl ? parseHttpUrl(referenceUrl) : undefined;
  const configured = reference?.outcome === 'valid' ? reference.url : undefined;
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
  const rejectionListeners = new Set<(commandId: string, failure: ApprovalFailure) => void>();
  let popup: Window | null = pickerWindow ?? null;
  let login: URL | undefined;
  let stream: EventSource | undefined;
  let sessionToken: string | undefined;
  let renewing: string | undefined;
  let approvalScope: string;
  let handshake: ReturnType<typeof setInterval> | undefined;
  let creationPopupCheck: ReturnType<typeof setInterval> | undefined;
  let active: AbortController | undefined;
  let receiveToken: ((token: string) => void) | undefined;
  let lastOutcome: Pick<TxChangedEvent, 'commandId' | 'status'> | undefined;
  let approval:
    | (ReturnType<typeof createApprovalReply> & {
        commandId: string;
        url: Promise<URL> | undefined;
        missedEvents: boolean;
      })
    | undefined;

  const createRpc = (token = sessionToken) => {
    lifetime.signal.throwIfAborted();
    return new WalletJSONRPCRemoteDAppAPI(new HttpTransport(endpoint, token));
  };

  const formatApprovalKey = (commandId: string) => 'canton-dex:gateway-approval:' + approvalScope + ':' + commandId;

  function clearApproval() {
    approval = undefined;
  }

  function recordOutcome(commandId: string, status: 'executed' | 'failed' | 'rejected') {
    lastOutcome = { commandId, status: status === 'rejected' ? 'failed' : status };
    const key = formatApprovalKey(commandId);
    // A refusal of a retry cannot rule out a receipt from the original transaction.
    saveWalletSession(key, status === 'rejected' ? (loadWalletSession(key) === 'retry' ? 'failed' : null) : status);
  }

  function onTransactionChanged(value: unknown) {
    const transaction = value as Partial<TxChangedEvent> | null;
    if (typeof transaction?.commandId !== 'string' || typeof transaction.status !== 'string') {
      notifications.disconnect();
      return;
    }
    const { commandId, status } = transaction;
    if (status !== 'executed' && status !== 'failed') return;
    if (approval?.commandId !== commandId) {
      const key = formatApprovalKey(commandId);
      const marker = loadWalletSession(key);
      if (marker !== 'pending' && marker !== 'retry') return;
      // After reconnecting there is no original approval callback. Keep the refusal for the restored ticket.
      if (status === 'failed') {
        const failure = ApprovalFailure.fromTransaction(
          marker === 'retry' && isUserRejection(transaction.error) ? undefined : transaction.error,
        );
        saveWalletSession(key, isUserRejection(failure) ? 'rejected' : 'failed');
        for (const listener of rejectionListeners) listener(commandId, failure);
        return;
      }
    }
    recordOutcome(commandId, status === 'failed' && isUserRejection(transaction.error) ? 'rejected' : status);
    approval?.receive(transaction);
  }

  function reserve() {
    lifetime.signal.throwIfAborted();
    if (!popup || popup.closed) popup = window.open('', '_blank', 'popup,width=520,height=760');
    if (!popup) throw new ApprovalFailure('not-submitted', 'Allow pop-ups for this site to open your wallet.');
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
      notifications.onAccountsChanged();
    }, popupCheckIntervalMs);
  }

  function dispose(reason = walletDisconnectedMessage) {
    if (lifetime.signal.aborted) return;
    lifetime.abort(new Error(reason));
    active?.abort(lifetime.signal.reason);
    stream?.close();
    rejectionListeners.clear();
    closePopup();
    notifications.status = undefined;
    sessionToken = undefined;
    clearApproval();
  }

  // The Gateway no longer accepts this login. Only a new login can continue.
  function expire(cause: unknown) {
    notifications.expire();
    return new Error(sessionExpiredMessage, { cause });
  }

  // The Gateway window signs in again when its token expires. Only the same wallet user and network keep the session.
  async function renew(token: string) {
    renewing = token;
    const status = await createRpc(token)
      .request({ method: 'status' })
      .catch(() => undefined);
    if (lifetime.signal.aborted || renewing !== token) return;
    renewing = undefined;
    const session = notifications.status?.session;
    if (
      session &&
      isWalletConnected(status?.connection) &&
      status.session?.userId === session.userId &&
      status.network?.networkId === notifications.status?.network?.networkId
    )
      sessionToken = token;
    else notifications.disconnect();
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
          if (!sessionToken || sessionToken === data.token) receiveToken?.(data.token);
          else if (renewing !== data.token) void renew(data.token);
          break;
        case WalletEvent.SPLICE_WALLET_LOGOUT:
          notifications.disconnect();
          break;
      }
    },
    { signal: lifetime.signal },
  );
  window.addEventListener('pagehide', notifications.disconnect, { signal: lifetime.signal });
  window.addEventListener('focus', notifications.onAccountsChanged, { signal: lifetime.signal });

  // Reserve immediately while the click still grants permission to open a window.
  async function prompt<T>(
    start: (win: Window, signal: AbortSignal, reply: WalletReply<T>) => Promise<void>,
    timeoutMessage?: string,
  ) {
    if (active) throw new ApprovalFailure('not-submitted', 'Finish the current wallet request first.');
    const win = reserve();
    const operation = new AbortController();
    active = operation;
    const popupCheck = setInterval(() => {
      if (win.closed)
        operation.abort(
          new Error(approval ? walletWindowClosedMessage + ' ' + activityHelpMessage : walletWindowClosedMessage),
        );
    }, popupCheckIntervalMs);
    try {
      return await waitForWalletReply<T>(
        operation.signal,
        (signal, reply) => start(win, signal, reply),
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
      return integratedCreation || (provider?.id === referenceGatewayProviderId && provider.providerType === 'remote');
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
      const token = await prompt<string>(async (win, signal, { resolve, reject }) => {
        const result = await createRpc().request({ method: 'connect' });
        signal.throwIfAborted();
        if (!result.userUrl) throw new Error('The gateway did not provide a login URL.');
        const target = requireHttpUrl(result.userUrl);
        if (target.origin !== endpoint.origin && !(loopbackAlias && target.origin === configured.origin)) {
          throw new Error('This wallet uses a different login origin. Enter its canonical gateway URL.');
        }
        login = target;
        let firstToken: string | undefined;
        receiveToken = (token) => {
          // UPGRADE(wallet-gateway 1.15): it announces login before redirecting, then announces again on
          // the authenticated landing page.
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
        const status = await sendWalletRequest(
          lifetime.signal,
          () => createRpc(token).request({ method: 'status' }),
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
        const scope = JSON.stringify([approvalEndpoint.href, status.session.userId, status.network?.networkId]);
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope));
        approvalScope = bytesToHex(new Uint8Array(digest));
        lifetime.signal.throwIfAborted();
        notifications.onStatusChanged(status);
        lifetime.signal.throwIfAborted();
        if (openForm) {
          if (!popup || popup.closed || !login) throw new Error(walletWindowClosedMessage);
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
            // A reconnect uses the token the Gateway window last renewed.
            headers: { ...init.headers, Authorization: 'Bearer ' + (sessionToken ?? token) },
          }),
      });
      stream.onerror = (event) => {
        if (approval) approval.missedEvents = true;
        if (stream?.readyState !== EventSource.CLOSED) return;
        if (event.code === 401) notifications.expire();
        else notifications.disconnect();
      };
      const options = { signal: lifetime.signal };
      stream.addEventListener('accountsChanged', notifications.onAccountsChanged, options);
      stream.addEventListener('statusChanged', createGatewayListener(notifications.onStatusChanged), options);
      stream.addEventListener('txChanged', createGatewayListener(onTransactionChanged), options);
    },
    async listAccounts() {
      lifetime.signal.throwIfAborted();
      if (!sessionToken) throw new Error(notConnectedMessage);
      try {
        return await listAllocatedAccounts(
          lifetime.signal,
          () => createRpc().request({ method: 'listAccounts' }),
          'The wallet did not return its accounts. Refresh accounts or reconnect the gateway.',
          notifications.status?.network?.networkId,
        );
      } catch (error) {
        if (isUnauthorized(error)) throw expire(error);
        throw error;
      }
    },
    ...createLedgerReader(lifetime.signal, (params) => createRpc().request({ method: 'ledgerApi', params })),
    ...(integratedCreation && {
      openCreation() {
        if (!login || !notifications.status) throw new Error(notConnectedMessage);
        openCreationForm(reserve(), login);
      },
    }),
    approvePing(challenge, onLateFailure, resuming) {
      return this.approveTransaction(createPingCommands(challenge), onLateFailure, resuming);
    },
    async approveTransaction(transaction, onLateFailure, resuming) {
      if (!sessionToken) throw new Error(notConnectedMessage);
      const commandId = transaction.commandId;
      const key = formatApprovalKey(commandId);
      const priorOutcome = lastOutcome?.commandId === commandId ? lastOutcome.status : undefined;
      if (priorOutcome === 'executed' || loadWalletSession(key) === 'executed') return;
      await prompt<undefined>(async (win, signal, reply) => {
        const listener = createApprovalReply(commandId, signal, reply, clearApproval, onLateFailure);
        // UPGRADE(wallet-gateway 1.15): every prepare allocates a new transaction ID, even with the same command ID.
        if (approval?.commandId === commandId) {
          Object.assign(approval, listener);
          if (approval.missedEvents) {
            throw new Error('The Gateway did not report an outcome. ' + activityHelpMessage);
          }
        } else {
          approval = {
            commandId,
            url: undefined,
            ...listener,
            missedEvents: stream?.readyState !== EventSource.OPEN,
          };
          const marker = loadWalletSession(key);
          if (!marker || marker === 'rejected' || marker === 'failed') {
            // Only the command marker survives reload; the approval URL and credentials stay in this session.
            const saved = saveWalletSession(key, marker === 'failed' ? 'retry' : 'pending');
            if (saved || (!marker && (!resuming || priorOutcome === 'failed'))) {
              lastOutcome = undefined;
              approval.url = createRpc()
                .request({ method: 'prepareExecute', params: transaction })
                .then((result) => {
                  const target = requireHttpUrl(result.userUrl);
                  if (target.origin !== login?.origin)
                    throw new Error('The wallet returned an approval URL outside its login origin.');
                  return target;
                });
            }
          }
        }
        const pending = approval;
        if (!pending.url) throw new Error('The Gateway approval URL is unavailable. ' + activityHelpMessage);
        const target = await pending.url.catch((error: unknown) => {
          if (isUserRejection(error)) {
            if (approval === pending) {
              recordOutcome(commandId, 'rejected');
              pending.fail(toJsonRpcError(error));
            }
            throw error;
          }
          if (isUnauthorized(error)) {
            // The Gateway refused the request, so the next login has no approval of this command to look for.
            if (approval === pending) {
              recordOutcome(commandId, 'rejected');
              // Expiring the session aborts the prompt, so report the refusal first.
              pending.fail(new ApprovalFailure('not-submitted', sessionExpiredMessage, { cause: error }));
            }
            throw expire(error);
          }
          pending.url = undefined;
          throw new Error('The Gateway did not return an approval URL. ' + activityHelpMessage, { cause: error });
        });
        signal.throwIfAborted();
        if (approval === pending) navigate(win, target);
      });
    },
    watchRejection(commandId, onRejected, onFailed) {
      const listener = (id: string, failure: ApprovalFailure) => {
        if (id !== commandId) return;
        if (isUserRejection(failure)) onRejected();
        else onFailed?.(failure);
      };
      rejectionListeners.add(listener);
      const marker = loadWalletSession(formatApprovalKey(commandId));
      if (marker === 'rejected') onRejected();
      if (marker === 'failed') onFailed?.(ApprovalFailure.fromTransaction());
      return () => rejectionListeners.delete(listener);
    },
    subscribe: notifications.subscribe,
    dispose,
  };
}
