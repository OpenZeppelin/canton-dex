import { DappSyncProvider } from '@canton-network/core-provider-dapp';
import { DappClient } from '@canton-network/dapp-sdk';
import { toJsonRpcError } from '@canton-network/core-rpc-errors';
import { WindowTransport } from '@canton-network/core-rpc-transport';
import { isSpliceMessageEvent, WalletEvent } from '@canton-network/core-types';

import {
  isWalletConnected,
  listAllocatedAccounts,
  createLedgerReader,
  createPingCommands,
  createApprovalReply,
  waitForWalletReply,
  sendWalletRequest,
  walletDisconnectedMessage,
  WalletNotifications,
  type Cip103Wallet,
} from './cip103-wallet.js';
import { ApprovalFailure, isUnauthorized, isUserRejection } from './wallet-errors.js';

/** The provider ID the official Canton wallet extension reports in its status. */
const officialProviderId = 'browser:ext:canton-wallet';

export function createExtensionWallet(target: string | NonNullable<Window['canton']>): Cip103Wallet {
  const transport = typeof target === 'string' ? new WindowTransport(window, { target }) : target;
  // Subscribe separately below so dispose can remove the SDK transport's window listener.
  const provider =
    transport instanceof WindowTransport ? new DappSyncProvider({ submit: transport.submit }) : transport;
  // window.canton narrows the ledgerApi parameter type; the four wallet methods have identical signatures.
  const client = new DappClient(provider as ConstructorParameters<typeof DappClient>[0]);
  let pendingApproval:
    | (ReturnType<typeof createApprovalReply> & {
        commandId: string;
        onLateFailure: ((reason: Error) => void) | undefined;
      })
    | undefined;
  let executedApprovalId: string | undefined;
  let submitting = false;
  const lifetime = new AbortController();
  const notifications = new WalletNotifications(dispose);
  const isOfficial = () => notifications.status?.provider?.id === officialProviderId;
  // The extension's status RPC can omit the identity already delivered by its connect event.
  const onStatusChanged = (value: unknown) => {
    if (typeof value !== 'object' || value === null || !('connection' in value)) {
      notifications.disconnect();
      return;
    }
    notifications.onStatusChanged({ ...notifications.status, ...value });
  };
  const events: Record<string, (value: unknown) => void> = {
    accountsChanged: notifications.onAccountsChanged,
    statusChanged: onStatusChanged,
    disconnect: notifications.disconnect,
    txChanged: (value) => pendingApproval?.receive(value),
  };
  let unsubscribe: () => void;
  if ('onNotification' in transport) {
    // The SDK listens on window for both RPC responses and extension notifications.
    window.addEventListener(
      'message',
      (event: MessageEvent<unknown>) => {
        if (event.source === window && event.origin === window.location.origin) return;
        if (
          isSpliceMessageEvent(event) &&
          (event.data.type === WalletEvent.SPLICE_WALLET_REQUEST ||
            event.data.type === WalletEvent.SPLICE_WALLET_RESPONSE)
        )
          event.stopImmediatePropagation();
      },
      { capture: true, signal: lifetime.signal },
    );
    unsubscribe = transport.onNotification((method, value) => events[method]?.(value));
  } else {
    for (const [event, listener] of Object.entries(events)) transport.on(event, listener);
    unsubscribe = () => {
      for (const [event, listener] of Object.entries(events)) transport.removeListener(event, listener);
    };
  }

  function clearApproval() {
    pendingApproval = undefined;
  }

  function dispose() {
    if (lifetime.signal.aborted) return;
    clearApproval();
    notifications.status = undefined;
    unsubscribe();
    lifetime.abort(new Error(walletDisconnectedMessage));
  }

  return {
    requiresPrimary: false,
    async connect() {
      const connectTimeoutMessage = 'The wallet did not respond. Open your wallet and try connecting again.';
      const result: unknown = await sendWalletRequest(lifetime.signal, () => client.connect(), connectTimeoutMessage);
      if (!isWalletConnected(result)) {
        const reason =
          result && typeof result === 'object' && 'networkReason' in result && typeof result.networkReason === 'string'
            ? result.networkReason
            : '';
        throw new Error(reason || 'Open your wallet, sign in and connect to the network.');
      }
      const status = await sendWalletRequest(lifetime.signal, () => client.status(), connectTimeoutMessage);
      lifetime.signal.throwIfAborted();
      onStatusChanged(status);
      lifetime.signal.throwIfAborted();
    },
    get creationInstructions() {
      if (isOfficial()) return 'Open Canton Wallet, choose Parties, then New. Return here and refresh your accounts.';
    },
    listAccounts() {
      return listAllocatedAccounts(
        lifetime.signal,
        () => client.listAccounts(),
        'The wallet did not return its accounts. Try again.',
        notifications.status?.network?.networkId,
      );
    },
    ...createLedgerReader(lifetime.signal, (params) => client.getProvider().request({ method: 'ledgerApi', params })),
    approvePing(challenge, onLateFailure) {
      return this.approveTransaction(createPingCommands(challenge), onLateFailure);
    },
    async approveTransaction(transaction, onLateFailure) {
      lifetime.signal.throwIfAborted();
      if (submitting) throw new ApprovalFailure('not-submitted', 'A wallet approval is already pending.');
      const commandId = transaction.commandId;
      if (executedApprovalId === commandId) return;
      if (pendingApproval?.commandId === commandId) {
        pendingApproval.onLateFailure = onLateFailure;
        throw new Error('Check the existing transaction approval in your wallet.');
      }
      submitting = true;
      try {
        await waitForWalletReply<undefined>(lifetime.signal, async (signal, reply) => {
          const handler = createApprovalReply(
            commandId,
            signal,
            reply,
            (outcome) => {
              if (outcome === 'executed') executedApprovalId = commandId;
              clearApproval();
            },
            (reason) => current.onLateFailure?.(reason),
          );
          const current = (pendingApproval = { ...handler, commandId, onLateFailure });
          try {
            await client.prepareExecute(transaction);
          } catch (cause) {
            if (pendingApproval === current) {
              if (isUserRejection(cause)) current.fail(toJsonRpcError(cause));
              else if (isUnauthorized(cause))
                current.fail(new ApprovalFailure('not-submitted', toJsonRpcError(cause).message, { cause }));
            }
            throw cause;
          }
          if (!isOfficial()) reply.resolve(undefined);
        });
      } finally {
        submitting = false;
      }
    },
    subscribe: notifications.subscribe,
    dispose,
  };
}
