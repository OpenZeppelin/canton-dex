import { pickCip103Wallet, createCip103Wallet } from './cip103-picker.js';
import { walletChangedMessage, type Cip103Wallet } from './cip103-wallet.js';
import { createSnapWallet, type SnapWallet } from './snap-wallet.js';

import { WalletError } from './wallet-errors.js';

export interface SnapSession {
  readonly wallet: SnapWallet;
  /** Check after each wallet prompt before submitting its result for this trader. */
  isCurrent(): boolean;
}

export interface WalletConnectionState {
  readonly identity: string | null;
  readonly connecting: boolean;
  readonly cip103Wallet: Cip103Wallet | null;
  readonly snapSession: SnapSession | null;
  readonly error: Error | null;
}

export type WalletConnection = ReturnType<typeof createWalletConnection>;

/** What the trader sees for each wallet kind. */
export const walletLabels = { snap: 'MetaMask + Canton Snap', cip103: 'Canton wallet (CIP-0103)' } as const;

/** Holds one wallet for one signed-in trader at a time: the MetaMask Canton Snap or a CIP-0103 wallet. */
export function createWalletConnection(
  identity: string | null = null,
  createWallet: (lifetime: AbortSignal) => SnapWallet = (lifetime) => createSnapWallet(undefined, lifetime),
) {
  let state: WalletConnectionState = {
    identity,
    cip103Wallet: null,
    connecting: false,
    snapSession: null,
    error: null,
  };
  let lifetime: AbortController | undefined;
  let connecting: Promise<void> | null = null;
  let unsubscribe: (() => void) | undefined;
  const listeners = new Set<() => void>();

  function update(changes: Partial<WalletConnectionState>) {
    state = { ...state, ...changes };
    for (const listener of listeners) listener();
  }

  function reset(identity: string | null, error: Error | null = null) {
    lifetime?.abort();
    state.cip103Wallet?.dispose();
    lifetime = undefined;
    connecting = null;
    unsubscribe?.();
    unsubscribe = undefined;
    update({ identity, cip103Wallet: null, connecting: false, snapSession: null, error });
  }

  /**
   * Keeps a connected CIP-0103 wallet for this trader and closes the wallet it replaces. Only a
   * disconnection ends the session. An account refresh keeps it, and each caller reads the wallet's
   * accounts before it asks for an approval.
   */
  function adoptCip103Wallet(wallet: Cip103Wallet) {
    if (!state.identity) {
      wallet.dispose();
      return;
    }
    reset(state.identity);
    unsubscribe = wallet.subscribe(
      () => {},
      (reason = walletChangedMessage) => {
        reset(state.identity, new Error(reason));
      },
    );
    update({ cip103Wallet: wallet });
  }

  return {
    adoptCip103Wallet,
    /** Opens the wallet picker and connects the chosen CIP-0103 wallet. Disconnecting meanwhile closes it. */
    async connectCip103(gatewayUrl: string) {
      if (!state.identity || state.connecting || state.cip103Wallet || state.snapSession) return;
      lifetime = new AbortController();
      const { signal } = lifetime;
      let wallet: Cip103Wallet | undefined;
      update({ connecting: true, error: null });
      try {
        const choice = await pickCip103Wallet(gatewayUrl, signal);
        if (!choice) return;
        wallet = await createCip103Wallet(choice, gatewayUrl, signal);
        if (signal.aborted) return;
        const pending = wallet;
        const dispose = () => {
          pending.dispose();
        };
        signal.addEventListener('abort', dispose, { once: true });
        await wallet.connect();
        signal.removeEventListener('abort', dispose);
        signal.throwIfAborted();
        adoptCip103Wallet(wallet);
        wallet = undefined;
      } catch (cause) {
        if (!signal.aborted)
          reset(state.identity, cause instanceof Error ? cause : new Error('Could not connect the wallet.'));
      } finally {
        wallet?.dispose();
        if (!signal.aborted) update({ connecting: false });
      }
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
    connectSnap: (): Promise<void> => {
      if (connecting) return connecting;
      if (state.cip103Wallet) reset(state.identity);
      if (state.connecting) return Promise.resolve();
      if (!state.identity || state.snapSession) return Promise.resolve();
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
            if (isCurrent()) reset(state.identity, new WalletError('snap', walletChangedMessage));
          });
          if (!isCurrent()) {
            stop();
            return;
          }
          unsubscribe = stop;
          if ((await wallet.loadStatus()) !== 'connected')
            throw new WalletError('snap', 'The Canton Snap is not connected. Try again.');
          if (isCurrent()) update({ snapSession: { wallet, isCurrent } });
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
