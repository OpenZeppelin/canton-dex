import { DappSyncProvider } from '@canton-network/core-provider-dapp';
import { DappClient } from '@canton-network/dapp-sdk';
import { toJsonRpcError } from '@canton-network/core-rpc-errors';
import { WindowTransport } from '@canton-network/core-rpc-transport';
import type { StatusEvent } from '@canton-network/core-wallet-dapp-rpc-client';
import { isUserRejection } from './wallet.js';
import {
  isWalletConnected,
  listAllocatedAccounts,
  transactionListener,
  walletReply,
  walletRequest,
  WalletNotifications,
  type PartyWallet,
  type WalletMethod,
} from './party-wallet.js';

export function extensionWallet(target: string | NonNullable<Window['canton']>): PartyWallet {
  const transport = typeof target === 'string' ? new WindowTransport(window, { target }) : target;
  // Subscribe separately below so dispose can remove the SDK transport's window listener.
  const provider =
    transport instanceof WindowTransport ? new DappSyncProvider({ submit: transport.submit }) : transport;
  // window.canton narrows the ledgerApi parameter type; the four wallet methods have identical signatures.
  const client: Pick<DappClient, WalletMethod> = new DappClient(
    provider as ConstructorParameters<typeof DappClient>[0],
  );
  let transaction: ReturnType<typeof transactionListener> | undefined;
  let submitting = false;
  const lifetime = new AbortController();
  const notifications = new WalletNotifications(dispose);
  const official = () => notifications.status?.provider?.id === 'browser:ext:canton-wallet';
  // The extension's status RPC can omit the identity already delivered by its connect event.
  const statusChanged = (value: unknown) => {
    const update = value as Partial<StatusEvent>;
    notifications.statusChanged({ ...notifications.status, ...update });
  };
  const events: Record<string, (value: unknown) => void> = {
    accountsChanged: notifications.accountsChanged,
    statusChanged,
    disconnect: notifications.disconnect,
    txChanged: (value) => transaction?.(value),
  };
  let unsubscribe: () => void;
  if ('onNotification' in transport) {
    unsubscribe = transport.onNotification((method, value) => events[method]?.(value));
  } else {
    for (const [event, listener] of Object.entries(events)) transport.on(event, listener);
    unsubscribe = () => {
      for (const [event, listener] of Object.entries(events)) transport.removeListener(event, listener);
    };
  }

  function dispose() {
    if (lifetime.signal.aborted) return;
    transaction = undefined;
    notifications.status = undefined;
    unsubscribe();
    lifetime.abort(new Error('The wallet disconnected. Connect again.'));
  }

  return {
    requiresPrimary: false,
    async connect() {
      const connectTimeoutMessage = 'The wallet did not respond. Open your wallet and try connecting again.';
      const result = await walletRequest(lifetime.signal, () => client.connect(), connectTimeoutMessage);
      if (!isWalletConnected(result))
        throw new Error(result.networkReason || 'Open your wallet, sign in and connect to the network.');
      const status = await walletRequest(lifetime.signal, () => client.status(), connectTimeoutMessage);
      lifetime.signal.throwIfAborted();
      statusChanged(status);
      lifetime.signal.throwIfAborted();
    },
    get creationInstructions() {
      if (official()) return 'Open Canton Wallet, choose Parties, then New. Return here and refresh your accounts.';
    },
    accounts() {
      return listAllocatedAccounts(
        lifetime.signal,
        () => client.listAccounts(),
        'The wallet did not return its accounts. Try again.',
      );
    },
    async submit(params, onLateFailure) {
      lifetime.signal.throwIfAborted();
      if (submitting) throw new Error('A wallet approval is already pending.');
      submitting = true;
      try {
        await walletReply<undefined>(lifetime.signal, async (signal, resolve, reject) => {
          const fail = (error: Error) => {
            transaction = undefined;
            if (signal.aborted) onLateFailure?.(error);
            else reject(error);
          };
          const receive = transactionListener(
            params.commandId,
            () => {
              transaction = undefined;
              resolve(undefined);
            },
            fail,
          );
          transaction = receive;
          try {
            await client.prepareExecute(params);
          } catch (cause) {
            if (transaction === receive && isUserRejection(cause)) fail(toJsonRpcError(cause));
            throw cause;
          }
          if (!official()) resolve(undefined);
        });
      } finally {
        submitting = false;
      }
    },
    subscribe: notifications.subscribe,
    dispose,
  };
}
