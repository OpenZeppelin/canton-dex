import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { WalletError, type CantonWallet, type WalletConnectionStatus } from '../wallet/types';
import { BACKGROUND_POLL_MS } from './polling';

const CONNECTION_CHECK_TIMEOUT_MS = 5_000;

export interface WalletConnection {
  status: WalletConnectionStatus;
  ready: boolean;
  checking: boolean;
  connecting: boolean;
  error: Error | undefined;
  /** Opens the wallet only in response to the reader's action. */
  connect(): Promise<void>;
}

interface ConnectionState {
  wallet: CantonWallet | null;
  enabled: boolean;
  status: WalletConnectionStatus;
  checking: boolean;
  connecting: boolean;
  error: Error | undefined;
}

interface ConnectionScope {
  live: boolean;
  version: number;
  /** Only passive checks own this flag; explicit connections own connection. */
  checking: boolean;
  probe: AbortController | null;
  connection: Promise<void> | null;
}

const WalletConnectionContext = createContext<WalletConnection | null>(null);

function initialState(wallet: CantonWallet | null, enabled: boolean): ConnectionState {
  return {
    wallet,
    enabled,
    status: wallet ? 'disconnected' : 'missing',
    checking: enabled && wallet !== null,
    connecting: false,
    error: undefined,
  };
}

function connectionError(error: unknown): Error {
  return error instanceof Error ? error : new Error('Could not connect the wallet. Try again.');
}

async function passiveStatus(wallet: CantonWallet, signal: AbortSignal): Promise<WalletConnectionStatus> {
  let cancel = () => {};
  let timer: number | undefined;
  const deadline = new Promise<WalletConnectionStatus>((_, reject) => {
    cancel = () => {
      window.clearTimeout(timer);
      reject(new Error('Wallet check cancelled.'));
    };
    signal.addEventListener('abort', cancel, { once: true });
    timer = window.setTimeout(
      () => reject(new Error('Wallet did not respond. Try connecting again.')),
      CONNECTION_CHECK_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([wallet.status(), deadline]);
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

/** Shares a passive Snap connection check across the trader's workspace. */
export function WalletConnectionProvider({
  wallet,
  enabled,
  children,
}: {
  wallet: CantonWallet | null;
  enabled: boolean;
  children: ReactNode;
}) {
  const [state, setState] = useState(() => initialState(wallet, enabled));
  const scope = useMemo<ConnectionScope>(
    () => ({ live: false, version: 0, checking: false, probe: null, connection: null }),
    [wallet, enabled],
  );

  const probe = useCallback(async () => {
    if (!enabled || !wallet || !scope.live || scope.connection || scope.checking) return;
    scope.checking = true;
    const version = ++scope.version;
    const controller = new AbortController();
    scope.probe = controller;
    setState((current) => ({ ...current, checking: true }));
    try {
      const status = await passiveStatus(wallet, controller.signal);
      if (scope.live && scope.version === version) {
        setState({ wallet, enabled, status, checking: false, connecting: false, error: undefined });
      }
    } catch (error) {
      if (scope.live && scope.version === version) {
        setState({
          wallet,
          enabled,
          status: 'disconnected',
          checking: false,
          connecting: false,
          error: connectionError(error),
        });
      }
    } finally {
      if (scope.version === version) {
        scope.checking = false;
        scope.probe = null;
      }
    }
  }, [wallet, enabled, scope]);

  useEffect(() => {
    scope.live = true;
    const initial = initialState(wallet, enabled);
    setState(document.visibilityState === 'hidden' ? { ...initial, checking: false } : initial);
    let interval: number | undefined;
    const refresh = () => {
      if (document.visibilityState !== 'hidden') void probe();
    };
    const onVisibility = () => {
      window.clearInterval(interval);
      interval = undefined;
      if (document.visibilityState === 'hidden') {
        // MetaMask can hide this tab during an explicit connection. Only the
        // passive check belongs to the visible screen and can be dropped here.
        if (scope.checking && scope.connection === null) {
          scope.version += 1;
          scope.probe?.abort();
          scope.probe = null;
          scope.checking = false;
          setState((current) => ({ ...current, checking: false }));
        }
        return;
      }
      refresh();
      interval = window.setInterval(refresh, BACKGROUND_POLL_MS);
    };
    if (enabled && wallet) {
      window.addEventListener('focus', refresh);
      document.addEventListener('visibilitychange', onVisibility);
      onVisibility();
    }
    return () => {
      scope.live = false;
      scope.version += 1;
      scope.probe?.abort();
      scope.probe = null;
      scope.checking = false;
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(interval);
    };
  }, [wallet, enabled, scope, probe]);

  const connect = useCallback((): Promise<void> => {
    if (!enabled) return Promise.resolve();
    if (!scope.live) return Promise.reject(new Error('The wallet session ended.'));
    if (!wallet) {
      const error = new WalletError('missing', 'MetaMask Flask is required.');
      setState({ ...initialState(wallet, enabled), error });
      return Promise.reject(error);
    }
    if (scope.connection) return scope.connection;
    const version = ++scope.version;
    scope.probe?.abort();
    scope.probe = null;
    scope.checking = false;
    setState({
      wallet,
      enabled,
      status: 'disconnected',
      checking: false,
      connecting: true,
      error: undefined,
    });

    const connection = Promise.resolve().then(async () => {
      try {
        if (!scope.live || scope.version !== version) return;
        await wallet.connect();
        if (!scope.live || scope.version !== version) return;
        const controller = new AbortController();
        scope.probe = controller;
        const status = await passiveStatus(wallet, controller.signal);
        if (!scope.live || scope.version !== version) return;
        if (status !== 'connected') {
          throw new WalletError(
            status === 'missing' ? 'missing' : 'snap',
            status === 'missing' ? 'MetaMask Flask is required.' : 'Wallet connection was not completed.',
          );
        }
        setState({ wallet, enabled, status, checking: false, connecting: false, error: undefined });
      } catch (error) {
        if (!scope.live || scope.version !== version) return;
        const failure = connectionError(error);
        setState({
          wallet,
          enabled,
          status: failure instanceof WalletError && failure.kind === 'missing' ? 'missing' : 'disconnected',
          checking: false,
          connecting: false,
          error: failure,
        });
        throw failure;
      } finally {
        if (scope.version === version) {
          scope.connection = null;
          scope.probe = null;
        }
      }
    });
    scope.connection = connection;
    return connection;
  }, [wallet, enabled, scope]);

  // A replacement wallet cannot inherit a previous adapter's permission.
  const current = state.wallet === wallet && state.enabled === enabled ? state : initialState(wallet, enabled);
  const value = useMemo<WalletConnection>(
    () => ({
      status: current.status,
      ready: !enabled || current.status === 'connected',
      checking: current.checking,
      connecting: current.connecting,
      error: current.error,
      connect,
    }),
    [current.status, current.checking, current.connecting, current.error, enabled, connect],
  );

  return <WalletConnectionContext.Provider value={value}>{children}</WalletConnectionContext.Provider>;
}

export function useWalletConnection(): WalletConnection {
  const connection = useContext(WalletConnectionContext);
  if (!connection) throw new Error('useWalletConnection requires a WalletConnectionProvider');
  return connection;
}
