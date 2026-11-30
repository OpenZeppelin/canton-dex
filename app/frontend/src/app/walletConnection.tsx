import { createWalletConnection, type WalletConnection, type WalletSession } from '@canton-dex/client/wallets';
import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';

type WalletContextValue = { connection: WalletConnection; session: WalletSession | null };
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
    <WalletContext.Provider value={{ connection: wallet, session: state.session }}>{children}</WalletContext.Provider>
  );
}

export function useWalletConnection(): WalletContextValue {
  const context = useContext(WalletContext);
  if (!context) throw new Error('useWalletConnection requires WalletConnectionProvider');
  return context;
}
