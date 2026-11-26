import { createWalletConnection, type WalletConnection, type WalletConnectionState } from '@canton-dex/client/wallets';
import { Button } from '@openzeppelin/ui-components';
import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ErrorBanner } from './async';

type WalletContextValue = WalletConnectionState & Pick<WalletConnection, 'connect' | 'disconnect'>;
const WalletContext = createContext<WalletContextValue | null>(null);

export function WalletConnectionProvider({
  identity,
  children,
  connection,
}: {
  identity: string | null;
  children: ReactNode;
  connection?: WalletConnection | undefined;
}) {
  const [wallet] = useState(() => connection ?? createWalletConnection(identity));
  const state = useSyncExternalStore(wallet.subscribe, wallet.getSnapshot);

  // Declared before the dispose effect: StrictMode's remount disposes first, and this then restores the identity.
  useLayoutEffect(() => {
    wallet.setIdentity(identity);
  }, [wallet, identity]);
  useLayoutEffect(
    () => () => {
      wallet.dispose();
    },
    [wallet],
  );

  if (state.identity !== identity) return null;
  return (
    <WalletContext.Provider value={{ ...state, connect: wallet.connect, disconnect: wallet.disconnect }}>
      {children}
    </WalletContext.Provider>
  );
}

export function useWalletConnection(): WalletContextValue {
  const context = useContext(WalletContext);
  if (!context) throw new Error('useWalletConnection requires WalletConnectionProvider');
  return context;
}

export function MetaMaskConnection() {
  const { error, session, connecting, connect, disconnect } = useWalletConnection();
  return (
    <div className="grid gap-3">
      <ErrorBanner error={error} />
      <Button
        variant={session ? 'secondary' : 'default'}
        aria-disabled={connecting}
        onClick={() => {
          if (connecting) return;
          if (session) disconnect();
          else void connect();
        }}
      >
        {connecting ? 'Finish or dismiss the prompt in MetaMask' : session ? 'Disconnect MetaMask' : 'Connect MetaMask'}
      </Button>
    </div>
  );
}
