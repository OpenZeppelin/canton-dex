import { createWalletConnection, type WalletConnection, type WalletConnectionState } from '@canton-dex/client/wallets';
import { Banner, Button } from '@openzeppelin/ui-components';
import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';

type WalletContextValue = WalletConnectionState & Pick<WalletConnection, 'connect' | 'disconnect'>;
const WalletContext = createContext<WalletContextValue | null>(null);

export function WalletConnectionProvider({ identity, children, connection }: {
  identity: string | null;
  children: ReactNode;
  connection?: WalletConnection;
}) {
  const [wallet] = useState(() => connection ?? createWalletConnection(identity));
  const state = useSyncExternalStore(wallet.subscribe, wallet.getSnapshot);

  useLayoutEffect(() => { wallet.setIdentity(identity); }, [wallet, identity]);
  useLayoutEffect(() => () => { wallet.dispose(); }, [wallet]);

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
      {error && <Banner variant="error" dismissible={false}>{error.message}</Banner>}
      <Button variant={session ? 'secondary' : 'default'} aria-disabled={connecting} onClick={() => {
        if (connecting) return;
        if (session) disconnect();
        else void connect();
      }}>
        {connecting ? 'Finish or dismiss the prompt in MetaMask' : session ? 'Disconnect MetaMask' : 'Connect MetaMask'}
      </Button>
    </div>
  );
}
