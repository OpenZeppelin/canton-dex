import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createCipConnection } from '../wallet/cip';
import { createMetaMaskWallet } from '../wallet/metamask';
import type { Candidate, CantonWallet, CipConnection, CipSnapshot, Wallet } from '../wallet/types';

export type SelectedWallet =
  | { kind: 'snap'; wallet: CantonWallet; isCurrent(): boolean }
  | { kind: 'cip103'; connection: CipConnection; account: Wallet; networkId: string };

interface ConnectionState {
  identity: string | null;
  pickerOpen: boolean;
  connecting: boolean;
  session: SelectedWallet | null;
  pendingAccounts: CipSnapshot | null;
  error: Error | null;
}

interface WalletConnection extends Omit<ConnectionState, 'identity'> {
  openPicker(trigger?: HTMLElement): void;
  returnFocus(): void;
  cancel(): void;
  connectSnap(): Promise<void>;
  connectCip(candidate: Candidate): Promise<void>;
  selectAccount(partyId: string): void;
  disconnect(): void;
}

/** The provider's mutable owner. A new `version` makes all earlier work stale. */
interface Scope {
  version: number;
  pending: Promise<void> | null;
  connection: CipConnection | null;
  accounts: CipSnapshot | null;
  unsubscribe: (() => void) | null;
  cleanup: Promise<void>;
}

const WalletConnectionContext = createContext<WalletConnection | null>(null);

function emptyState(identity: string | null, connecting = false): ConnectionState {
  return { identity, pickerOpen: false, connecting, session: null, pendingAccounts: null, error: null };
}

function failure(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error('Could not connect the wallet. Try again.');
}

/** Owns the one wallet picker, prompt, and connection for the signed-in identity. */
export function WalletConnectionProvider({ identity, children }: { identity: string | null; children: ReactNode }) {
  const [snap] = useState(() => createMetaMaskWallet());
  const [state, setState] = useState(() => emptyState(identity));
  const scope = useRef<Scope>({
    version: 0, pending: null, connection: null, accounts: null, unsubscribe: null,
    cleanup: Promise.resolve(),
  }).current;
  const trigger = useRef<HTMLElement | null>(null);
  const activeIdentity = useRef(identity);
  activeIdentity.current = identity;
  const patch = (next: Partial<ConnectionState>) => { setState((value) => ({ ...value, ...next })); };

  function current(version = scope.version) {
    return scope.version === version && activeIdentity.current === identity;
  }

  function detach() {
    scope.unsubscribe?.();
    scope.unsubscribe = null;
    scope.accounts = null;
  }

  function release() {
    detach();
    const { connection, version } = scope;
    scope.connection = null;
    if (connection) {
      scope.cleanup = scope.cleanup.then(() => connection.disconnect()).catch((cause: unknown) => {
        if (current(version)) patch({ error: failure(cause) });
      });
    }
    return scope.cleanup;
  }

  function reset(next: Partial<ConnectionState> = {}) {
    scope.version += 1;
    // A cancelled prompt still owns its RPC until the wallet answers.
    if (scope.pending) detach();
    else void release();
    setState({ ...emptyState(activeIdentity.current, scope.pending !== null), ...next });
  }

  // A login change or unmount makes all earlier work stale.
  useEffect(() => () => { reset(); }, [identity]);

  function changed(version: number) {
    if (current(version)) reset({ error: new Error('The wallet account or network changed. Connect again.') });
  }

  function start(run: (version: number) => Promise<void>): Promise<void> {
    if (scope.pending) return scope.pending;
    if (!identity || !current()) return Promise.resolve();
    reset({ connecting: true, pickerOpen: true });
    const version = scope.version;
    const operation = Promise.resolve().then(async () => {
      try {
        await scope.cleanup;
        if (current(version)) await run(version);
      } catch (cause) {
        if (current(version)) patch({ error: failure(cause) });
        await release();
      } finally {
        if (!current(version)) await release();
        if (scope.pending === operation) scope.pending = null;
        patch({ connecting: false });
      }
    });
    scope.pending = operation;
    return operation;
  }

  function connectSnap() {
    return start(async (version) => {
      await snap.connect();
      if (!current(version)) return;
      scope.unsubscribe = await snap.subscribe(() => { changed(version); });
      if (!current(version)) return;
      if (await snap.status() !== 'connected') throw new Error('The Canton Snap is not connected. Try again.');
      if (current(version)) patch({ pickerOpen: false, session: { kind: 'snap', wallet: snap, isCurrent: () => current(version) } });
    });
  }

  function select(account: Wallet) {
    const { connection, accounts } = scope;
    if (!connection || !accounts) return;
    scope.accounts = null;
    const session: SelectedWallet = { kind: 'cip103', connection, account, networkId: accounts.networkId };
    patch({ pickerOpen: false, pendingAccounts: null, session });
  }

  function connectCip(candidate: Candidate) {
    return start(async (version) => {
      const connection = createCipConnection(candidate);
      scope.connection = connection;
      await connection.connect();
      if (!current(version)) return;
      scope.unsubscribe = connection.subscribe(() => { changed(version); });
      // Re-read with listeners attached so a connection-time change cannot survive selection.
      const snapshot = await connection.snapshot();
      if (!current(version)) return;
      const [first, ...others] = snapshot.accounts;
      if (!first) throw new Error('This wallet has no available account on its connected network.');
      scope.accounts = snapshot;
      if (others.length > 0) patch({ pendingAccounts: snapshot });
      else select(first);
    });
  }

  const visible = state.identity === identity ? state : emptyState(identity, scope.pending !== null);
  const value: WalletConnection = {
    ...visible,
    openPicker(origin) {
      if (!identity || !current() || scope.pending) return;
      trigger.current = origin ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      patch({ pickerOpen: true, error: null });
    },
    returnFocus() { if (trigger.current?.isConnected) trigger.current.focus(); },
    cancel: () => { reset(); },
    disconnect: () => { reset(); },
    connectSnap,
    connectCip,
    selectAccount(partyId) {
      const account = scope.accounts?.accounts.find((item) => item.partyId === partyId);
      if (account && current() && !scope.pending) select(account);
    },
  };
  return <WalletConnectionContext.Provider value={value}>{children}</WalletConnectionContext.Provider>;
}

export function useWalletConnection(): WalletConnection {
  const connection = useContext(WalletConnectionContext);
  if (!connection) throw new Error('useWalletConnection requires WalletConnectionProvider');
  return connection;
}
