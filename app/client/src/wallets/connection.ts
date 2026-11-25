import { createMetaMaskWallet } from './metamask.js';
import type { CantonWallet } from './types.js';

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
export function createWalletConnection(identity: string | null = null, createWallet: () => CantonWallet = createMetaMaskWallet) {
  let state: WalletConnectionState = { identity, connecting: false, session: null, error: null };
  let revision = 0;
  let pending: Promise<void> | null = null;
  let unsubscribe: (() => void) | undefined;
  const listeners = new Set<() => void>();

  function update(changes: Partial<WalletConnectionState>) {
    state = { ...state, ...changes };
    for (const listener of listeners) listener();
  }

  function reset(identity: string | null, error: Error | null = null) {
    revision++;
    unsubscribe?.();
    unsubscribe = undefined;
    update({ identity, session: null, error });
  }

  return {
    /** Returns the same snapshot until a connection event occurs. */
    getSnapshot: () => state,
    /** Watches for state changes until the caller unsubscribes. */
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Drops the previous trader's session and ignores replies to their outstanding prompts. */
    setIdentity: (identity: string | null) => {
      if (identity !== state.identity) reset(identity);
    },
    /** Connects the Canton Snap. Repeated clicks share one MetaMask prompt. */
    connect: (): Promise<void> => {
      if (pending) return pending;
      if (!state.identity || state.session) return Promise.resolve();
      const attempt = ++revision;
      const isCurrent = () => revision === attempt;
      pending = Promise.resolve().then(async () => {
        try {
          if (!isCurrent()) return;
          const wallet = createWallet();
          await wallet.connect();
          if (!isCurrent()) return;
          const stop = await wallet.subscribe(() => {
            if (isCurrent()) reset(state.identity, new Error('The wallet account or network changed. Connect again.'));
          });
          if (!isCurrent()) {
            stop();
            return;
          }
          unsubscribe = stop;
          if (await wallet.status() !== 'connected') throw new Error('The Canton Snap is not connected. Try again.');
          if (isCurrent()) update({ session: { wallet, isCurrent } });
        } catch (cause) {
          if (isCurrent()) reset(state.identity, cause instanceof Error ? cause : new Error('Could not connect MetaMask. Try again.'));
        } finally {
          pending = null;
          update({ connecting: false });
        }
      });
      update({ connecting: true, error: null });
      return pending;
    },
    /** Disconnects locally and ignores replies from the previous session. */
    disconnect: () => { reset(state.identity); },
    /** Removes the MetaMask listeners and releases this connection's subscribers. */
    dispose: () => {
      reset(null);
      listeners.clear();
    },
  };
}
