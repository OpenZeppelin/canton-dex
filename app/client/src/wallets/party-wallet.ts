import { toJsonRpcError } from '@canton-network/core-rpc-errors';
import type {
  PrepareExecuteParams,
  StatusEvent,
  TxChangedEvent,
  Wallet,
} from '@canton-network/core-wallet-dapp-rpc-client';
import { createPingArguments, type PartyChallenge } from '@canton-dex/shared';

export type WalletReply<T> = Pick<PromiseWithResolvers<T>, 'resolve' | 'reject'>;
const walletReplyTimeoutMs = 5 * 60_000;

export type PartyAccount = Readonly<Pick<Wallet, 'partyId' | 'disabled'> & { primary?: Wallet['primary'] }>;

/** A transaction for the wallet to prepare, approve and submit. The wallet tracks its approval by `commandId`. */
export type WalletTransaction = PrepareExecuteParams & { commandId: string };

export const sessionExpired = 'Your wallet session expired. Connect again.';
export const walletChanged = 'The wallet account or network changed. Connect again.';
type Disconnected = (reason?: string) => void;

export interface Cip103Wallet {
  /** The reference Gateway approves with its primary account. */
  readonly requiresPrimary: boolean;
  connect(creation?: { userId: string; openForm: boolean }): Promise<void>;
  listAccounts(): Promise<readonly PartyAccount[]>;
  /** Requests wallet approval. The venue confirms the Ping in Canton. */
  approvePing(challenge: PartyChallenge, onLateFailure?: (reason: Error) => void, resuming?: boolean): Promise<void>;
  /**
   * Asks the wallet to approve and submit the transaction. A repeated call for the same `commandId`
   * follows the pending approval instead of preparing the transaction again.
   */
  approveTransaction(
    transaction: WalletTransaction,
    onLateFailure?: (reason: Error) => void,
    resuming?: boolean,
  ): Promise<void>;
  openCreation?(): void;
  readonly creationInstructions?: string | undefined;
  reserve?(): void;
  release?(): void;
  /** `disconnected` receives a reason when the wallet knows one, such as an expired session. */
  subscribe(changed: () => void, disconnected: Disconnected): () => void;
  dispose(): void;
}

export function loadWalletSession(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function saveWalletSession(key: string, value: string | null): boolean {
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function isWalletConnected(connection: unknown): connection is { isConnected: true; isNetworkConnected: true } {
  return (
    typeof connection === 'object' &&
    connection !== null &&
    'isConnected' in connection &&
    connection.isConnected === true &&
    'isNetworkConnected' in connection &&
    connection.isNetworkConnected === true
  );
}

export class WalletNotifications {
  status: Partial<StatusEvent> | undefined;
  private listeners: { changed: () => void; disconnected: Disconnected } | undefined;
  constructor(private readonly dispose: (reason?: string) => void) {}

  subscribe = (changed: () => void, disconnected: Disconnected) => {
    const listeners = { changed, disconnected };
    this.listeners = listeners;
    return () => {
      if (this.listeners === listeners) this.listeners = undefined;
    };
  };

  onAccountsChanged = () => {
    this.listeners?.changed();
  };
  // Window and stream events call this with their event, so it takes no reason.
  disconnect = () => {
    this.end();
  };
  /** The wallet rejected the session's credentials. Pending requests fail with the same reason. */
  expire = () => {
    this.end(sessionExpired);
  };
  private end(reason?: string) {
    const listeners = this.listeners;
    this.listeners = undefined;
    this.dispose(reason);
    listeners?.disconnected(reason);
  }
  onStatusChanged = (value: unknown) => {
    const next = value as Partial<StatusEvent> | null;
    const previous = this.status;
    if (
      !isWalletConnected(next?.connection) ||
      (previous?.network && previous.network.networkId !== next.network?.networkId) ||
      (previous?.session && previous.session.userId !== next.session?.userId)
    ) {
      this.disconnect();
      return;
    }
    this.status = {
      connection: { ...next.connection },
      ...(next.provider && { provider: { ...next.provider } }),
      ...(next.network && { network: { ...next.network } }),
      ...(next.session && { session: { ...next.session } }),
    };
    this.onAccountsChanged();
  };
}

/** Both wallet transports emit txChanged for all transactions, including intermediate states. */
export function createPingReply(
  commandId: string,
  signal: AbortSignal,
  { resolve, reject }: WalletReply<undefined>,
  finish: (outcome: 'executed' | 'failed') => void,
  onLateFailure?: (reason: Error) => void,
) {
  function fail(error: Error) {
    finish('failed');
    if (signal.aborted) onLateFailure?.(error);
    else reject(error);
  }
  return {
    fail,
    receive(value: unknown) {
      const transaction = value as TxChangedEvent | null;
      if (transaction?.commandId !== commandId) return;
      if (transaction.status === 'executed') {
        finish('executed');
        resolve(undefined);
      } else if (transaction.status === 'failed') {
        const message = transaction.error?.message ?? 'The wallet transaction failed.';
        fail(transaction.error ? toJsonRpcError({ ...transaction.error, message }) : new Error(message));
      }
    },
  };
}

/** A popup or extension can disappear without returning an RPC response. */
export async function waitForWalletReply<T>(
  lifetime: AbortSignal,
  start: (signal: AbortSignal, reply: WalletReply<T>) => Promise<void>,
  timeoutMessage = 'The wallet request timed out. Check confirmation.',
) {
  lifetime.throwIfAborted();
  const timeout = new AbortController();
  const signal = AbortSignal.any([lifetime, timeout.signal]);
  const timer = setTimeout(() => {
    timeout.abort(new Error(timeoutMessage));
  }, walletReplyTimeoutMs);
  try {
    return await new Promise<T>((resolve, reject) => {
      signal.onabort = () => {
        reject(signal.reason as Error);
      };
      void start(signal, { resolve, reject }).catch(reject);
    });
  } finally {
    signal.onabort = null;
    clearTimeout(timer);
    timeout.abort();
  }
}

export function sendWalletRequest<T>(lifetime: AbortSignal, request: () => Promise<T>, timeoutMessage?: string) {
  return waitForWalletReply<T>(lifetime, (_, { resolve }) => request().then(resolve), timeoutMessage);
}

export async function listAllocatedAccounts(
  lifetime: AbortSignal,
  listAccounts: () => Promise<Wallet[]>,
  timeoutMessage: string,
  networkId?: string,
) {
  const accounts = await sendWalletRequest(lifetime, listAccounts, timeoutMessage);
  lifetime.throwIfAborted();
  return accounts.filter(
    (account) =>
      account.status === 'allocated' && (!networkId || !account.networkId || account.networkId === networkId),
  );
}

export function createPingCommands({
  preparationId,
  partyId,
  operator,
  synchronizerId,
  challenge,
  templateId,
}: PartyChallenge) {
  return {
    commandId: preparationId,
    actAs: [partyId],
    synchronizerId,
    commands: [{ CreateCommand: { templateId, createArguments: createPingArguments(partyId, operator, challenge) } }],
  } satisfies PrepareExecuteParams;
}
