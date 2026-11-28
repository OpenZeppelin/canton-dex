import { disclosuresMatchSynchronizer, WalletTransaction } from '@canton-dex/shared';
import { Value } from '@sinclair/typebox/value';
import type { DexClient } from '../client.js';
import { selectCantonWallet, walletForSelection } from './picker.js';
import { sha256Hex, walletExecution, type PartyWallet, type WalletExecution } from './party-wallet.js';
import { createMetaMaskWallet } from './metamask.js';
import { isKeyIndex, isUserRejection, WalletError, type CantonWallet } from './wallet.js';

export interface WalletSession {
  readonly wallet: CantonWallet;
  /** Check after each wallet prompt before submitting its result for this trader. */
  isCurrent(): boolean;
}

export interface WalletConnectionState {
  readonly identity: string | null;
  readonly connecting: boolean;
  readonly session: WalletSession | null;
  readonly error: Error | null;
}

export type WalletConnection = ReturnType<typeof createWalletConnection>;

/** Connects MetaMask for one signed-in trader at a time. */
export function createWalletConnection(
  identity: string | null = null,
  createWallet: (lifetime: AbortSignal) => CantonWallet = (lifetime) => createMetaMaskWallet(undefined, lifetime),
) {
  let state: WalletConnectionState = { identity, connecting: false, session: null, error: null };
  let scope = new AbortController();
  let lifetime: AbortController | undefined;
  let connecting: Promise<void> | null = null;
  let unsubscribe: (() => void) | undefined;
  const listeners = new Set<() => void>();

  function update(changes: Partial<WalletConnectionState>) {
    state = { ...state, ...changes };
    for (const listener of listeners) listener();
  }

  function reset(identity: string | null, error: Error | null = null) {
    scope.abort();
    scope = new AbortController();
    lifetime?.abort();
    lifetime = undefined;
    connecting = null;
    unsubscribe?.();
    unsubscribe = undefined;
    update({ identity, connecting: false, session: null, error });
  }

  return {
    /** Capture for a wallet operation that must end on disconnect or identity change. */
    get signal() {
      return scope.signal;
    },
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Drops the previous trader's session and ignores replies to their outstanding prompts. */
    setIdentity: (identity: string | null) => {
      if (identity !== state.identity) reset(identity);
    },
    /** Connects the Canton Snap. Repeated clicks share one MetaMask prompt. */
    connect: (): Promise<void> => {
      if (connecting) return connecting;
      if (!state.identity || state.session) return Promise.resolve();
      lifetime = new AbortController();
      const { signal } = lifetime;
      const isCurrent = () => !signal.aborted;
      const pending = Promise.resolve().then(async () => {
        try {
          if (!isCurrent()) return;
          const wallet = createWallet(signal);
          await wallet.connect();
          if (!isCurrent()) return;
          const stop = await wallet.subscribe(() => {
            if (isCurrent())
              reset(state.identity, new WalletError('snap', 'The wallet account or network changed. Connect again.'));
          });
          if (!isCurrent()) {
            stop();
            return;
          }
          unsubscribe = stop;
          if ((await wallet.status()) !== 'connected')
            throw new WalletError('snap', 'The Canton Snap is not connected. Try again.');
          if (isCurrent()) update({ session: { wallet, isCurrent } });
        } catch (cause) {
          if (isCurrent())
            reset(
              state.identity,
              cause instanceof Error
                ? cause
                : new WalletError('snap', 'Could not connect MetaMask. Try again.', { cause }),
            );
        } finally {
          if (isCurrent()) {
            connecting = null;
            update({ connecting: false });
          }
        }
      });
      connecting = pending;
      update({ connecting: true, error: null });
      return pending;
    },
    /** Disconnects locally and ignores replies from the previous session. */
    disconnect: () => {
      reset(state.identity);
    },
    dispose: () => {
      reset(null);
      listeners.clear();
    },
  };
}

export type TransactionResult =
  | ({ status: 'executed' } & WalletExecution)
  | ({ status: 'submitted' } & Partial<WalletExecution>)
  | { status: 'unknown' | 'rejected' };
type TransactionId = Pick<WalletTransaction, 'partyId' | 'commandId' | 'synchronizerId'>;
type VerifyTransaction = (walletReceipt: WalletExecution | undefined) => Promise<WalletExecution | null>;
interface WalletAttempt {
  digest: string;
  result: TransactionResult;
  snap?: { preparedTransactionHash: string; submissionId: string };
}

function attemptKey(accountId: string, { partyId, commandId, synchronizerId }: TransactionId) {
  return 'canton-dex:transaction:' + JSON.stringify([accountId, partyId, synchronizerId, commandId]);
}

function withReceipt(status: 'executed' | 'submitted', receipt: WalletExecution): TransactionResult {
  const evidence = walletExecution(receipt);
  if (!evidence) throw new Error('Invalid ledger transaction receipt.');
  return { status, ...evidence };
}

function readAttempt(key: string, expectedDigest?: string): WalletAttempt | null {
  const raw = window.localStorage.getItem(key);
  if (raw === null) return null;
  const attempt = JSON.parse(raw) as Partial<WalletAttempt> | null;
  if (
    !attempt ||
    typeof attempt.digest !== 'string' ||
    !attempt.result ||
    !['submitted', 'unknown', 'rejected', 'executed'].includes(attempt.result.status) ||
    (attempt.result.status === 'executed' && !walletExecution(attempt.result)) ||
    (attempt.snap && (!attempt.snap.preparedTransactionHash || !attempt.snap.submissionId))
  ) {
    throw new Error('The saved transaction cannot be read. Check its status on Canton.');
  }
  if (expectedDigest !== undefined && attempt.digest !== expectedDigest) {
    throw new Error('This command ID was already used for different transaction details.');
  }
  return attempt as WalletAttempt;
}

async function claimAttempt(key: string, next: WalletAttempt, checkSession: () => void) {
  return navigator.locks.request(key, () => {
    checkSession();
    const prior = readAttempt(key, next.digest);
    if (prior) return prior.result;
    window.localStorage.setItem(key, JSON.stringify(next));
    return null;
  });
}

async function saveResult(key: string, result: TransactionResult): Promise<TransactionResult> {
  return navigator.locks.request(key, () => {
    const current = readAttempt(key);
    if (!current) throw new Error('The saved transaction is missing. Check its status on Canton.');
    if (
      current.result.status === 'executed' ||
      current.result.status === 'rejected' ||
      (current.result.status === 'submitted' &&
        current.result.updateId &&
        result.status === 'submitted' &&
        !result.updateId)
    )
      return current.result;
    window.localStorage.setItem(key, JSON.stringify({ ...current, result }));
    return result;
  });
}

async function sendCantonTransaction(
  wallet: PartyWallet,
  intent: WalletTransaction,
  key: string,
): Promise<TransactionResult> {
  const { partyId, ...command } = intent;
  // A late notification can improve the persisted result after the RPC returns.
  const record = (result: TransactionResult) => {
    void saveResult(key, result).catch(() => {});
  };
  const failed = (cause: Error) => {
    if (isUserRejection(cause)) record({ status: 'rejected' });
  };
  try {
    const receipt = await wallet.submit({ ...command, actAs: [partyId] }, failed, false, (value) => {
      record(withReceipt('submitted', value));
    });
    return receipt ? withReceipt('submitted', receipt) : { status: 'submitted' };
  } catch (error) {
    if (isUserRejection(error)) return { status: 'rejected' };
    throw error;
  }
}

async function linkedProfile(client: DexClient, partyId: string, signal?: AbortSignal) {
  const profile = await client.me(signal ? { signal } : {});
  if (!partyId || profile.partyId !== partyId || profile.role !== 'TRADER')
    throw new Error('The party does not match the signed-in trader.');
  return profile;
}

/** The saved wallet receipt can locate the update. The verifier must match its effects, party and synchronizer. */
export async function resumeTransaction(
  client: DexClient,
  id: TransactionId,
  verify?: VerifyTransaction,
): Promise<TransactionResult | null> {
  const { accountId } = await linkedProfile(client, id.partyId);
  const key = attemptKey(accountId, id);
  const attempt = readAttempt(key);
  if (!attempt || attempt.result.status === 'rejected' || attempt.result.status === 'executed')
    return attempt?.result ?? null;
  if (attempt.snap) {
    const { preparedTransactionHash, submissionId } = attempt.snap;
    const completion = await client.transactions.completion({
      partyId: id.partyId,
      synchronizerId: id.synchronizerId,
      preparedTransactionHash,
      submissionId,
    });
    if (completion.status === 'confirmed') return saveResult(key, withReceipt('executed', completion));
    if (completion.status === 'rejected') return saveResult(key, { status: 'rejected' });
  }
  if (verify) {
    const receipt = await verify(attempt.result.status === 'submitted' ? walletExecution(attempt.result) : undefined);
    if (receipt) return saveResult(key, withReceipt('executed', receipt));
  }
  return attempt.result;
}

export interface LinkedWalletSession {
  readonly kind: 'snap' | 'cip103';
  readonly partyId: string;
  readonly signal: AbortSignal;
  dispose(): void;
  executeTransaction(intent: WalletTransaction): Promise<TransactionResult>;
}

interface LinkedWalletOptions {
  kind: LinkedWalletSession['kind'];
  partyId: string;
  gatewayUrl?: string | undefined;
  keyIndex?: number | undefined;
  signal?: AbortSignal | undefined;
}

/** Opens the selected wallet from a user gesture. Its session ends when its owner or wallet disconnects. */
export async function connectLinkedWallet(
  client: DexClient,
  options: LinkedWalletOptions,
): Promise<LinkedWalletSession | null> {
  const { kind, partyId, gatewayUrl = '', keyIndex = 0 } = options;
  const life = new AbortController();
  const signal = options.signal ? AbortSignal.any([life.signal, options.signal]) : life.signal;
  signal.throwIfAborted();
  let cip: PartyWallet | undefined;
  let accountRevision = 0;
  let snap: WalletConnection | undefined;
  let unsubscribe: (() => void) | undefined;
  const dispose = () => {
    life.abort(new Error('Wallet session ended. Connect again.'));
  };
  signal.addEventListener(
    'abort',
    () => {
      unsubscribe?.();
      snap?.dispose();
    },
    { once: true },
  );
  window.addEventListener('pagehide', dispose, { signal });
  async function checkAccount() {
    if (!cip) return;
    const accounts = await cip.accounts();
    signal.throwIfAborted();
    const matches = accounts.filter((account) => account.partyId === partyId);
    if (
      !matches.length ||
      matches.some((account) => account.disabled) ||
      (cip.requiresPrimary && !matches.some((account) => account.primary))
    ) {
      throw new Error('Choose the enabled wallet account for the linked party and make it primary if required.');
    }
  }
  try {
    if (kind === 'cip103') {
      const choice = await selectCantonWallet(gatewayUrl, signal);
      if (!choice) {
        dispose();
        return null;
      }
      cip = await walletForSelection(choice, gatewayUrl, signal);
      signal.throwIfAborted();
    }
    const { accountId } = await linkedProfile(client, partyId, signal);
    signal.throwIfAborted();
    let snapKey: Awaited<ReturnType<CantonWallet['publicKey']>> | undefined;
    if (cip) {
      await cip.connect();
      signal.throwIfAborted();
      unsubscribe = cip.subscribe(() => {
        const revision = ++accountRevision;
        void checkAccount().catch(() => {
          if (revision === accountRevision) dispose();
        });
      }, dispose);
      await checkAccount();
    } else {
      if (!isKeyIndex(keyIndex)) throw new Error('Invalid wallet key index.');
      snap = createWalletConnection(accountId);
      await snap.connect();
      signal.throwIfAborted();
      const { session, error } = snap.getSnapshot();
      if (!session) throw error ?? new Error('Connect MetaMask to continue.');
      unsubscribe = snap.subscribe(() => {
        if (!session.isCurrent()) dispose();
      });
      snapKey = await session.wallet.publicKey(keyIndex);
      signal.throwIfAborted();
      if (!partyId.endsWith('::' + snapKey.fingerprint)) throw new Error('Choose the wallet key for the linked party.');
    }
    let busy = false;
    return {
      kind,
      partyId,
      signal,
      dispose,
      async executeTransaction(input) {
        signal.throwIfAborted();
        if (busy) throw new Error('A wallet request is already pending.');
        const json = JSON.stringify(input, (_, value: unknown) =>
          value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
            : value,
        );
        const intent: unknown = JSON.parse(json);
        if (!Value.Check(WalletTransaction, intent) || intent.partyId !== partyId)
          throw new Error('Invalid transaction for the linked party.');
        if (!disclosuresMatchSynchronizer(intent.synchronizerId, intent.disclosedContracts))
          throw new Error('A disclosed contract belongs to a different synchronizer.');
        busy = true;
        try {
          cip?.reserve?.();
          const current = await linkedProfile(client, partyId, signal);
          signal.throwIfAborted();
          if (current.accountId !== accountId) {
            dispose();
            throw new Error('The signed-in trader changed.');
          }
          const key = attemptKey(accountId, intent);
          const digest = await sha256Hex(json);
          const original = readAttempt(key, digest);
          if (original) return original.result;
          const attempt: WalletAttempt = { digest, result: { status: 'unknown' } };
          const revision = accountRevision;
          let send: () => Promise<TransactionResult>;
          if (cip) {
            const wallet = cip;
            await checkAccount();
            send = () => sendCantonTransaction(wallet, intent, key);
          } else {
            const wallet = snap?.getSnapshot().session?.wallet;
            const keyToSign = snapKey;
            const sign = wallet?.signTransaction?.bind(wallet);
            if (!sign || !keyToSign) throw new Error('This wallet cannot sign prepared transactions.');
            const prepared = await client.transactions.prepare(intent, { signal });
            const submissionId = crypto.randomUUID();
            attempt.snap = { preparedTransactionHash: prepared.preparedTransactionHash, submissionId };
            send = async () => {
              let signed;
              try {
                signal.throwIfAborted();
                signed = await sign(prepared, intent, keyToSign, keyIndex);
                signal.throwIfAborted();
              } catch (cause) {
                // The signature never reached Canton, so this claim can be retried safely.
                await navigator.locks.request(key, () => {
                  if (readAttempt(key)?.snap?.submissionId === submissionId) window.localStorage.removeItem(key);
                });
                throw cause;
              }
              const { preparedTransaction, hashingSchemeVersion } = prepared;
              const receipt = await client.transactions.execute(
                {
                  partyId,
                  synchronizerId: intent.synchronizerId,
                  preparedTransaction,
                  hashingSchemeVersion,
                  submissionId,
                  ...signed,
                },
                { signal },
              );
              return withReceipt('executed', receipt);
            };
          }
          const prior = await claimAttempt(key, attempt, () => {
            signal.throwIfAborted();
            if (revision !== accountRevision)
              throw new Error('The wallet accounts changed. Review the party and try again.');
          });
          if (prior) return prior;
          signal.throwIfAborted();
          return await saveResult(key, await send());
        } finally {
          cip?.release?.();
          busy = false;
        }
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
