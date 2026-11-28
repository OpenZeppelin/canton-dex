import { toJsonRpcError } from '@canton-network/core-rpc-errors';
import type {
  PrepareExecuteParams,
  StatusEvent,
  TxChangedEvent,
  TxChangedExecutedPayload,
  Wallet,
} from '@canton-network/core-wallet-dapp-rpc-client';
import { pingArguments, type PartyChallenge } from '@canton-dex/shared';
import { bytesToHex } from '@canton-dex/shared/bytes';

export type WalletCommands = PrepareExecuteParams & { commandId: string };
export type WalletExecution = TxChangedExecutedPayload;
export type WalletReply<T> = Pick<PromiseWithResolvers<T>, 'resolve' | 'reject'>;
const walletReplyTimeoutMs = 5 * 60_000;

export type PartyAccount = Readonly<Pick<Wallet, 'partyId' | 'disabled'> & { primary?: Wallet['primary'] }>;

export interface PartyWallet {
  /** The reference Gateway approves with its primary account. */
  readonly requiresPrimary: boolean;
  connect(creation?: { userId: string; openForm: boolean }): Promise<void>;
  accounts(): Promise<readonly PartyAccount[]>;
  /** An acknowledgement can precede execution. The callbacks receive later outcomes for this command. */
  submit(
    params: WalletCommands,
    onLateFailure?: (reason: Error) => void,
    resuming?: boolean,
    onLateExecution?: (execution: WalletExecution) => void,
  ): Promise<WalletExecution | undefined>;
  create?(): void;
  readonly creationInstructions?: string | undefined;
  reserve?(): void;
  release?(): void;
  subscribe(changed: () => void, disconnected: () => void): () => void;
  dispose(): void;
}

export function readWalletSession(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeWalletSession(key: string, value: string | null): boolean {
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function isWalletConnected(
  connection: { isConnected?: unknown; isNetworkConnected?: unknown } | null | undefined,
): connection is { isConnected: true; isNetworkConnected: true } {
  return connection?.isConnected === true && connection.isNetworkConnected === true;
}

export class WalletNotifications {
  status: Partial<StatusEvent> | undefined;
  private onAccounts: (() => void) | undefined;
  private onDisconnect: (() => void) | undefined;
  constructor(private readonly dispose: () => void) {}

  subscribe = (changed: () => void, disconnected: () => void) => {
    this.onAccounts = changed;
    this.onDisconnect = disconnected;
    return () => {
      this.onAccounts = this.onDisconnect = undefined;
    };
  };

  accountsChanged = () => {
    this.onAccounts?.();
  };
  disconnect = () => {
    this.dispose();
    this.onDisconnect?.();
  };
  statusChanged = (value: unknown) => {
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
    this.accountsChanged();
  };
}

/** Both wallet transports emit txChanged for all transactions, including intermediate states. */
export function transactionReply(
  signal: AbortSignal,
  { resolve, reject }: WalletReply<WalletExecution | undefined>,
  clear: () => void,
  onLateFailure?: (reason: Error) => void,
  onLateExecution?: (execution: WalletExecution) => void,
) {
  function fail(error: Error) {
    clear();
    if (signal.aborted) onLateFailure?.(error);
    else reject(error);
  }
  return {
    fail,
    receive(transaction: TxChangedEvent) {
      if (transaction.status === 'executed') {
        clear();
        const execution = walletExecution(transaction.payload);
        if (!signal.aborted) resolve(execution);
        else if (execution) onLateExecution?.(execution);
      } else if (transaction.status === 'failed') {
        const message = transaction.error?.message ?? 'The wallet transaction failed.';
        fail(transaction.error ? toJsonRpcError({ ...transaction.error, message }) : new Error(message));
      }
    },
  };
}

export function walletExecution(payload: Partial<WalletExecution> | undefined): WalletExecution | undefined {
  if (typeof payload?.updateId !== 'string' || !payload.updateId.trim()) return;
  const { updateId, completionOffset } = payload;
  if (typeof completionOffset !== 'number' || !Number.isSafeInteger(completionOffset) || completionOffset < 0) return;
  return { updateId, completionOffset };
}

/** A popup or extension can disappear without returning an RPC response. */
export async function walletReply<T>(
  lifetime: AbortSignal,
  start: (signal: AbortSignal, reply: WalletReply<T>) => Promise<void>,
  timeoutMessage = 'The wallet request timed out. Check confirmation.',
) {
  lifetime.throwIfAborted();
  const operation = new AbortController();
  const signal = AbortSignal.any([lifetime, operation.signal]);
  const timer = setTimeout(() => {
    operation.abort(new Error(timeoutMessage));
  }, walletReplyTimeoutMs);
  try {
    return await new Promise<T>((resolve, reject) => {
      signal.onabort = () => {
        reject(signal.reason as Error);
      };
      const reply: WalletReply<T> = {
        resolve(value) {
          signal.onabort = null;
          resolve(value);
          operation.abort();
        },
        reject(reason) {
          operation.abort(reason);
        },
      };
      void start(signal, reply).catch(reply.reject);
    });
  } finally {
    signal.onabort = null;
    clearTimeout(timer);
    operation.abort();
  }
}

export function walletRequest<T>(lifetime: AbortSignal, request: () => Promise<T>, timeoutMessage?: string) {
  return walletReply<T>(lifetime, (_, { resolve }) => request().then(resolve), timeoutMessage);
}

export async function listAllocatedAccounts(
  lifetime: AbortSignal,
  listAccounts: () => Promise<Wallet[]>,
  timeoutMessage: string,
  networkId?: string,
) {
  const accounts = await walletRequest(lifetime, listAccounts, timeoutMessage);
  lifetime.throwIfAborted();
  return accounts.filter(
    (account) =>
      account.status === 'allocated' && (!networkId || !account.networkId || account.networkId === networkId),
  );
}

export async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

export async function pingCommands(input: PartyChallenge): Promise<WalletCommands> {
  const { partyId, operator, synchronizerId, challenge, templateId } = input;
  const createArguments = pingArguments(partyId, operator, challenge);
  return {
    commandId: await sha256Hex(challenge),
    actAs: [partyId],
    synchronizerId,
    commands: [{ CreateCommand: { templateId, createArguments } }],
  };
}
