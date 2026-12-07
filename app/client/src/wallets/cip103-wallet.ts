import { toJsonRpcError } from '@canton-network/core-rpc-errors';
import type {
  LedgerApi,
  PrepareExecuteParams,
  StatusEvent,
  TxChangedEvent,
  Wallet,
} from '@canton-network/core-wallet-dapp-rpc-client';
import {
  createDepositExercise,
  createPingArguments,
  toDepositTerms,
  verifyDepositCommand,
  type DepositPreparation,
  type DepositQuote,
  type PartyChallenge,
} from '@canton-dex/shared';
import { isRecord } from './helpers.js';

export type WalletReply<T> = Pick<PromiseWithResolvers<T>, 'resolve' | 'reject'>;
const walletReplyTimeoutMs = 5 * 60_000;

export type PartyAccount = Readonly<Pick<Wallet, 'partyId' | 'disabled'> & { primary?: Wallet['primary'] }>;

/** A transaction for the wallet to prepare, approve and submit. The wallet tracks its approval by `commandId`. */
export type WalletTransaction = PrepareExecuteParams & { commandId: string };

export const sessionExpiredMessage = 'Your wallet session expired. Connect again.';
export const walletChangedMessage = 'The wallet account or network changed. Connect again.';
export const walletDisconnectedMessage = 'The wallet disconnected. Connect again.';
export const walletWindowClosedMessage = 'Wallet window closed.';
type Disconnected = (reason?: string) => void;

export interface Cip103Wallet {
  /** The reference Gateway approves with its primary account. */
  readonly requiresPrimary: boolean;
  connect(creation?: { userId: string; openForm: boolean }): Promise<void>;
  listAccounts(): Promise<readonly PartyAccount[]>;
  /** Reads an active contract on the wallet's participant with the linked party's authority. */
  loadContract(partyId: string, contractId: string): Promise<unknown>;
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

export function createContractLoader(lifetime: AbortSignal, ledgerApi: LedgerApi): Cip103Wallet['loadContract'] {
  return async (partyId, contractId) => {
    const filtersByParty = { [partyId]: { cumulative: [{ identifierFilter: { WildcardFilter: { value: {} } } }] } };
    const result: unknown = await sendWalletRequest(lifetime, () =>
      ledgerApi({
        requestMethod: 'post',
        resource: '/v2/events/events-by-contract-id',
        body: { contractId, eventFormat: { verbose: true, filtersByParty } },
      }),
    );
    if (!isRecord(result) || result.archived || !isRecord(result.created))
      throw new Error('The wallet could not find the active contract.');
    return result.created.createdEvent;
  };
}

/** Reads the linked party's grant from its participant before asking it to authorize the deposit. */
export async function approveCip103Deposit(
  wallet: Cip103Wallet,
  preparation: DepositPreparation,
  reviewed: DepositQuote,
  partyId: string,
  onBeforeApproval: () => void,
) {
  if (preparation.wallet !== 'cip103') throw new Error('Use the Snap wallet for this deposit.');
  const { command } = preparation;
  verifyDepositCommand(preparation, reviewed, partyId);
  const accounts = await wallet.listAccounts();
  if (!accounts.some((a) => a.partyId === partyId && !a.disabled && (!wallet.requiresPrimary || a.primary)))
    throw new Error('Select the linked party in your wallet before approving this deposit.');
  const grant = await wallet.loadContract(partyId, command.grantContractId);
  if (
    !isRecord(grant) ||
    grant.templateId !== command.grantTemplateId ||
    grant.contractId !== command.grantContractId ||
    !isRecord(grant.createArgument) ||
    grant.createArgument.poolCid !== reviewed.input.poolId ||
    grant.createArgument.trader !== partyId
  )
    throw new Error('Your participant could not verify the pool access for this deposit.');
  onBeforeApproval();
  await wallet.approveTransaction({
    commandId: preparation.requestId,
    actAs: [partyId],
    synchronizerId: command.synchronizerId,
    disclosedContracts: command.disclosedContracts,
    commands: [createDepositExercise(command, toDepositTerms(preparation.requestId, reviewed))],
  });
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
    this.end(sessionExpiredMessage);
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
