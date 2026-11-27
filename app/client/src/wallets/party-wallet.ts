import { toJsonRpcError } from '@canton-network/core-rpc-errors';
import type { RequestArgs, UnknownRpcTypes } from '@canton-network/core-types';
import type {
  PrepareExecuteParams,
  StatusEvent,
  TxChangedEvent,
  Wallet,
} from '@canton-network/core-wallet-dapp-rpc-client';
import { pingArguments, type PartyChallenge } from '@canton-dex/shared';
import { bytesToHex } from '@canton-dex/shared/bytes';

export type PingCommands = PrepareExecuteParams & { commandId: string };
const walletReplyTimeoutMs = 5 * 60_000;

export type WalletMethod = 'connect' | 'status' | 'listAccounts' | 'prepareExecute';
export interface WalletRpc<Rpc extends UnknownRpcTypes> {
  request<M extends WalletMethod>(args: RequestArgs<Rpc, M>): Promise<Rpc[M]['result']>;
}

export type PartyAccount = Readonly<Pick<Wallet, 'partyId' | 'disabled'> & { primary?: Wallet['primary'] }>;

export interface PartyWallet {
  /** The reference Gateway approves with its primary account. */
  readonly requiresPrimary: boolean;
  connect(creation?: { userId: string; openForm: boolean }): Promise<void>;
  accounts(): Promise<readonly PartyAccount[]>;
  /** A failure after the promise settles is delivered to the callback while this command is current. */
  submit(params: PingCommands, onLateFailure?: (reason: Error) => void, resuming?: boolean): Promise<void>;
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
export function transactionListener(
  commandId: string,
  executed: () => void,
  failed: (error: Error & { code?: number }) => void,
) {
  return (value: unknown) => {
    const transaction = value as TxChangedEvent | null;
    if (transaction?.commandId !== commandId) return;
    if (transaction.status === 'executed') executed();
    if (transaction.status === 'failed') {
      const message = transaction.error?.message ?? 'The wallet transaction failed.';
      failed(transaction.error ? toJsonRpcError({ ...transaction.error, message }) : new Error(message));
    }
  };
}

/** A popup or extension can disappear without returning an RPC response. */
export async function walletReply<T>(
  lifetime: AbortSignal,
  start: (signal: AbortSignal, resolve: (value: T) => void, reject: (error: Error) => void) => Promise<void>,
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
      signal.addEventListener(
        'abort',
        () => {
          reject(signal.reason as Error);
        },
        { once: true },
      );
      void start(signal, resolve, reject).catch(reject);
    });
  } finally {
    clearTimeout(timer);
    timeout.abort();
  }
}

export function walletRequest<T>(lifetime: AbortSignal, request: () => Promise<T>, timeoutMessage?: string) {
  return walletReply<T>(lifetime, (_, resolveReply) => request().then(resolveReply), timeoutMessage);
}

export async function listAllocatedAccounts(
  lifetime: AbortSignal,
  listAccounts: () => Promise<Wallet[]>,
  timeoutMessage: string,
) {
  const accounts = await walletRequest(lifetime, listAccounts, timeoutMessage);
  lifetime.throwIfAborted();
  return accounts.filter((account) => account.status === 'allocated');
}

export async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

export async function pingCommands({
  partyId,
  operator,
  synchronizerId,
  challenge,
  templateId,
}: PartyChallenge): Promise<PingCommands> {
  return {
    commandId: await sha256Hex(challenge),
    actAs: [partyId],
    synchronizerId,
    commands: [
      {
        CreateCommand: {
          templateId,
          createArguments: pingArguments(partyId, operator, challenge),
        },
      },
    ],
  };
}
