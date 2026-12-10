import { toJsonRpcError } from '@canton-network/core-rpc-errors';
import type {
  LedgerApi,
  ExerciseCommand,
  PrepareExecuteParams,
  StatusEvent,
  TxChangedEvent,
  Wallet,
} from '@canton-network/core-wallet-dapp-rpc-client';
import {
  ALLOCATION_INTERFACE_ID,
  ALLOCATION_SENDER_SIDE,
  SwapTerms,
  createSwapExercise,
  createSwapRecoveryExercise,
  toSwapRecoveryCommandId,
  getSwapInputInstrument,
  isSwapDeadlineInRange,
  swapDeadlineMessage,
  verifySwapRecovery,
  verifyLiquidityCommand,
  type SwapAuthorization,
  type SwapRecovery,
  type SwapRequest,
  createLiquidityExercise,
  REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
  REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE,
  findHolding,
  toWithdrawalTerms,
  verifyWithdrawalCommand,
  type WithdrawalPreparation,
  type WithdrawalQuote,
  createPingArguments,
  HOLDING_INTERFACE_ID,
  selectDepositHoldings,
  toDepositTerms,
  verifyDepositCommand,
  type HoldingCandidate,
  type LiquidityWalletCommand,
  type DepositPreparation,
  type DepositQuote,
  type PartyChallenge,
} from '@canton-dex/shared';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { DexClient } from '../client.js';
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
  loadContract(partyId: string, contractId: string, interfaceId?: string): Promise<unknown>;
  /** Lists the linked party's active token standard holdings on the wallet's participant. */
  listHoldings(partyId: string): Promise<HoldingCandidate[]>;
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

/** Reads the linked party's contracts through the wallet's Ledger API, with that party's authority. */
export function createLedgerReader(
  lifetime: AbortSignal,
  ledgerApi: LedgerApi,
): Pick<Cip103Wallet, 'loadContract' | 'listHoldings'> {
  const request = (params: Parameters<LedgerApi>[0]) => sendWalletRequest<unknown>(lifetime, () => ledgerApi(params));
  const filterFor = (partyId: string, identifierFilter: object) => ({
    verbose: true,
    filtersByParty: { [partyId]: { cumulative: [{ identifierFilter }] } },
  });
  return {
    async loadContract(partyId, contractId, interfaceId) {
      const eventFormat = filterFor(
        partyId,
        interfaceId
          ? { InterfaceFilter: { value: { interfaceId, includeInterfaceView: true } } }
          : { WildcardFilter: { value: {} } },
      );
      const result = await request({
        requestMethod: 'post',
        resource: '/v2/events/events-by-contract-id',
        body: { contractId, eventFormat },
      });
      if (!isRecord(result) || result.archived || !isRecord(result.created))
        throw new Error('The wallet could not find the active contract.');
      return result.created.createdEvent;
    },
    async listHoldings(partyId) {
      const end = await request({ requestMethod: 'get', resource: '/v2/state/ledger-end' });
      if (!isRecord(end) || typeof end.offset !== 'number')
        throw new Error('The wallet could not read its ledger end.');
      const interfaceFilter = { interfaceId: HOLDING_INTERFACE_ID, includeInterfaceView: true };
      const entries = await request({
        requestMethod: 'post',
        resource: '/v2/state/active-contracts',
        body: {
          activeAtOffset: end.offset,
          eventFormat: filterFor(partyId, { InterfaceFilter: { value: interfaceFilter } }),
        },
      });
      if (!Array.isArray(entries)) throw new Error('The wallet could not list your holdings.');
      return entries.flatMap(toHoldingCandidate);
    },
  };
}

/** Reads a holding from an active contract entry. A lock counts even after its expiry, until the registry releases it. */
function toHoldingCandidate(entry: unknown): HoldingCandidate[] {
  const event = isRecord(entry) && isRecord(entry.contractEntry) && entry.contractEntry.JsActiveContract;
  const created = isRecord(event) && event.createdEvent;
  const views = isRecord(created) && created.interfaceViews;
  const view: unknown = Array.isArray(views) && isRecord(views[0]) && views[0].viewValue;
  if (!isRecord(created) || typeof created.contractId !== 'string' || !isRecord(view)) return [];
  const { account, instrumentId, amount, lock } = view;
  if (
    !isRecord(account) ||
    typeof account.owner !== 'string' ||
    typeof account.id !== 'string' ||
    !isRecord(instrumentId) ||
    typeof instrumentId.admin !== 'string' ||
    typeof instrumentId.id !== 'string' ||
    typeof amount !== 'string'
  )
    return [];
  const provider = typeof account.provider === 'string' ? account.provider : null;
  return [
    {
      contractId: created.contractId,
      account: { owner: account.owner, provider, id: account.id },
      instrumentId: { admin: instrumentId.admin, id: instrumentId.id },
      amount,
      locked: lock !== null && lock !== undefined,
    },
  ];
}

const createHoldingMissingError = (amount: string, instrumentId: string) =>
  new Error(`Your wallet needs one unlocked holding of at least ${amount} ${instrumentId}.`);

async function requireWalletParty(wallet: Cip103Wallet, partyId: string) {
  const accounts = await wallet.listAccounts();
  if (!accounts.some((a) => a.partyId === partyId && !a.disabled && (!wallet.requiresPrimary || a.primary)))
    throw new Error('Select the linked party in your wallet before approving this request.');
}

/**
 * Reads the linked party's grant and holdings from its own participant, then asks the wallet to approve the request
 * choice that `createExercise` builds from the holdings. `createExercise` throws when no holding fits, before the
 * wallet prompts and before `onBeforeApproval` marks the request pending.
 */
async function approveCip103Request(
  wallet: Cip103Wallet,
  {
    requestId,
    command,
    partyId,
    poolId,
  }: { requestId: string; command: LiquidityWalletCommand; partyId: string; poolId: string },
  createExercise: (holdings: readonly HoldingCandidate[]) => ExerciseCommand,
  onBeforeApproval: () => void | Promise<void>,
  onLateFailure?: (reason: Error) => void,
) {
  await requireWalletParty(wallet, partyId);
  const grant = await wallet.loadContract(partyId, command.grantContractId);
  if (
    !isRecord(grant) ||
    grant.templateId !== command.grantTemplateId ||
    grant.contractId !== command.grantContractId ||
    !isRecord(grant.createArgument) ||
    grant.createArgument.poolCid !== poolId ||
    grant.createArgument.trader !== partyId
  )
    throw new Error('Your participant could not verify the pool access for this request.');
  const exercise = createExercise(await wallet.listHoldings(partyId));
  await onBeforeApproval();
  const transaction = {
    commandId: requestId,
    actAs: [partyId],
    synchronizerId: command.synchronizerId,
    disclosedContracts: command.disclosedContracts,
    commands: [exercise],
  };
  if (onLateFailure) await wallet.approveTransaction(transaction, onLateFailure);
  else await wallet.approveTransaction(transaction);
}

/** Approves the reviewed deposit with one unlocked holding of each pool token that the wallet selects. */
export async function approveCip103Deposit(
  wallet: Cip103Wallet,
  preparation: DepositPreparation,
  reviewed: DepositQuote,
  partyId: string,
  onBeforeApproval: () => void,
) {
  if (preparation.wallet !== 'cip103') throw new Error('Use the Snap wallet for this deposit.');
  const { command, requestId, instruments } = preparation;
  verifyDepositCommand(preparation, reviewed, partyId);
  const terms = toDepositTerms(requestId, reviewed);
  await approveCip103Request(
    wallet,
    { requestId, command, partyId, poolId: reviewed.input.poolId },
    (holdings) => {
      const selection = selectDepositHoldings(holdings, partyId, instruments, terms);
      if (selection.outcome === 'missing') throw createHoldingMissingError(selection.amount, selection.instrumentId);
      return createLiquidityExercise(command, REQUEST_LIQUIDITY_DEPOSIT_CHOICE, terms, selection.holdings);
    },
    onBeforeApproval,
  );
}

/** Approves the reviewed withdrawal with one unlocked LP holding that covers the amount, which the wallet selects. */
export async function approveCip103Withdrawal(
  wallet: Cip103Wallet,
  preparation: WithdrawalPreparation,
  reviewed: WithdrawalQuote,
  partyId: string,
  onBeforeApproval: () => void,
) {
  if (preparation.wallet !== 'cip103') throw new Error('Use the Snap wallet for this withdrawal.');
  const { command, requestId, lpInstrument } = preparation;
  verifyWithdrawalCommand(preparation, reviewed, partyId);
  const terms = toWithdrawalTerms(requestId, reviewed);
  await approveCip103Request(
    wallet,
    { requestId, command, partyId, poolId: reviewed.input.poolId },
    (holdings) => {
      const lpHoldingCid = findHolding(holdings, partyId, lpInstrument, terms.lpAmount);
      if (!lpHoldingCid) throw createHoldingMissingError(terms.lpAmount, lpInstrument.id);
      return createLiquidityExercise(command, REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE, terms, { lpHoldingCid });
    },
    onBeforeApproval,
  );
}

/** The dispatch claim omits amounts. The wallet sends them to its participant. */
export async function approveCip103Swap(
  wallet: Cip103Wallet,
  authorization: SwapAuthorization,
  reviewed: SwapTerms & { poolId: string },
  partyId: string,
  claimDispatch: DexClient['swaps']['claimSwapDispatch'],
  onBeforeApproval?: () => void,
  onLateFailure?: (reason: Error) => void,
  getVenueTimeMs = Date.now,
) {
  const { poolId, requestId, direction, amountIn, minOut, settlementDeadline } = reviewed;
  const terms = { requestId, direction, amountIn, minOut, settlementDeadline };
  const { command, instruments } = authorization;
  verifyLiquidityCommand(
    command,
    {
      isReviewedQuote:
        authorization.wallet === 'cip103' && authorization.poolId === poolId && Value.Check(SwapTerms, terms),
      partyId,
      poolId,
      settlementDeadline,
    },
    getVenueTimeMs(),
  );
  const verifyDeadline = () => {
    if (!isSwapDeadlineInRange(settlementDeadline, authorization, getVenueTimeMs()))
      throw new Error(swapDeadlineMessage);
  };
  await approveCip103Request(
    wallet,
    { requestId, command, partyId, poolId },
    (holdings) => {
      const instrument = getSwapInputInstrument(instruments, direction);
      const inputHoldingCid = findHolding(holdings, partyId, instrument, amountIn);
      if (!inputHoldingCid) throw createHoldingMissingError(amountIn, instrument.id);
      return createSwapExercise(command, terms, inputHoldingCid);
    },
    async () => {
      verifyDeadline();
      await claimDispatch(requestId, { poolId, grantCid: command.grantContractId, settlementDeadline });
      verifyDeadline();
      onBeforeApproval?.();
    },
    onLateFailure,
  );
}

/** The owner can withdraw either outstanding allocation after expiry, including after losing pool access. */
export async function approveCip103SwapRecovery(
  wallet: Cip103Wallet,
  recovery: SwapRecovery,
  reviewed: SwapRequest,
  leg: SwapRecovery['leg'],
  partyId: string,
  onLateFailure?: (reason: Error) => void,
) {
  const { disclosedContract, synchronizerId, allocationInterfaceId } = recovery;
  const contractId = verifySwapRecovery(recovery, reviewed, leg, partyId);
  await requireWalletParty(wallet, partyId);
  const event = await wallet.loadContract(partyId, contractId, ALLOCATION_INTERFACE_ID);
  const binding = Type.Const({
    interfaceId: allocationInterfaceId,
    viewStatus: { code: 0 },
    viewValue: {
      settlement: { id: reviewed.swapId, cid: reviewed.poolId },
      allocation: {
        authorizer: { owner: partyId },
        transferLegSides: leg === 'input' ? [{ side: ALLOCATION_SENDER_SIDE }] : [],
      },
    },
  });
  const activeAllocation = Type.Object({
    contractId: Type.Literal(contractId),
    templateId: Type.Literal(disclosedContract.templateId),
    interfaceViews: Type.Array(Type.Unknown(), { contains: binding }),
  });
  if (!Value.Check(activeAllocation, event))
    throw new Error('Your participant could not verify the swap allocation to withdraw.');
  const transaction = {
    commandId: await toSwapRecoveryCommandId(contractId),
    actAs: [partyId],
    synchronizerId,
    disclosedContracts: [disclosedContract],
    commands: [createSwapRecoveryExercise(allocationInterfaceId, contractId, partyId)],
  };
  await wallet.approveTransaction(transaction, onLateFailure);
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
