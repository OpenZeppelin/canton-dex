import { selectCantonWallet, selectedPartyWallet } from './picker.js';
import { walletChanged, type PartyWallet } from './party-wallet.js';
import { createMetaMaskWallet } from './metamask.js';
import { WalletError, type CantonWallet } from './wallet.js';

export interface WalletSession {
  readonly wallet: CantonWallet;
  /** Check after each wallet prompt before submitting its result for this trader. */
  isCurrent(): boolean;
}

export interface WalletConnectionState {
  readonly identity: string | null;
  readonly connecting: boolean;
  readonly partyWallet: PartyWallet | null;
  readonly session: WalletSession | null;
  readonly error: Error | null;
}

export type WalletConnection = ReturnType<typeof createWalletConnection>;

/** Holds one wallet for one signed-in trader at a time: the MetaMask Canton Snap or a CIP-0103 wallet. */
export function createWalletConnection(
  identity: string | null = null,
  createWallet: (lifetime: AbortSignal) => CantonWallet = (lifetime) => createMetaMaskWallet(undefined, lifetime),
) {
  let state: WalletConnectionState = { identity, partyWallet: null, connecting: false, session: null, error: null };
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
    state.partyWallet?.dispose();
    lifetime = undefined;
    connecting = null;
    unsubscribe?.();
    unsubscribe = undefined;
    update({ identity, partyWallet: null, connecting: false, session: null, error });
  }

  /**
   * Keeps a connected CIP-0103 wallet for this trader and closes the wallet it replaces. Only a
   * disconnection ends the session. An account refresh keeps it, and each caller reads the wallet's
   * accounts before it asks for an approval.
   */
  function usePartyWallet(wallet: PartyWallet) {
    if (!state.identity) {
      wallet.dispose();
      return;
    }
    reset(state.identity);
    unsubscribe = wallet.subscribe(
      () => {},
      (reason = walletChanged) => {
        reset(state.identity, new Error(reason));
      },
    );
    update({ partyWallet: wallet });
  }

  return {
    usePartyWallet,
    /** Opens the wallet picker and connects the chosen CIP-0103 wallet. Disconnecting meanwhile closes it. */
    async connectCanton(gatewayUrl: string) {
      if (!state.identity || state.connecting || state.partyWallet || state.session) return;
      lifetime = new AbortController();
      const { signal } = lifetime;
      let wallet: PartyWallet | undefined;
      update({ connecting: true, error: null });
      try {
        const choice = await selectCantonWallet(gatewayUrl, signal);
        if (!choice) return;
        wallet = await selectedPartyWallet(choice, gatewayUrl, signal);
        if (signal.aborted) return;
        const pending = wallet;
        const dispose = () => {
          pending.dispose();
        };
        signal.addEventListener('abort', dispose, { once: true });
        await wallet.connect();
        signal.removeEventListener('abort', dispose);
        signal.throwIfAborted();
        usePartyWallet(wallet);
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
    connect: (): Promise<void> => {
      if (connecting) return connecting;
      if (state.partyWallet) reset(state.identity);
      if (state.connecting) return Promise.resolve();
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
            if (isCurrent()) reset(state.identity, new WalletError('snap', walletChanged));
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
