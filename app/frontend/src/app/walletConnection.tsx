import { Button } from '@openzeppelin/ui-components';
import {
  createWalletConnection,
  walletLabels,
  type WalletConnection,
  type WalletConnectionState,
} from '@canton-dex/client/wallets';
import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';

type WalletContextValue = WalletConnectionState & {
  connection: WalletConnection;
  disconnect: WalletConnection['disconnect'];
};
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
    <WalletContext.Provider value={{ connection: wallet, disconnect: wallet.disconnect, ...state }}>
      {children}
    </WalletContext.Provider>
  );
}

export function useWalletConnection(): WalletContextValue {
  const context = useContext(WalletContext);
  if (!context) throw new Error('useWalletConnection requires WalletConnectionProvider');
  return context;
}

/** The navbar's wallet control: connects a CIP-0103 wallet or the Canton Snap, or disconnects the connected one. */
export function NavbarWallet() {
  const { connection, snapSession, cip103Wallet, connecting } = useWalletConnection();
  const [choosing, setChoosing] = useState(false);
  if (snapSession || cip103Wallet)
    return (
      <Button size="sm" variant="secondary" onClick={connection.disconnect}>
        Disconnect wallet
      </Button>
    );
  return (
    <div className="wallet-picker">
      <Button
        size="sm"
        variant="secondary"
        aria-expanded={choosing}
        disabled={connecting}
        onClick={() => {
          setChoosing(!choosing);
        }}
      >
        {connecting ? 'Connecting…' : 'Connect wallet'}
      </Button>
      {choosing && (
        <div role="group" aria-label="Choose a wallet" className="wallet-options">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setChoosing(false);
              void connection.connectCip103(import.meta.env.VITE_WALLET_GATEWAY_URL);
            }}
          >
            {walletLabels.cip103}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setChoosing(false);
              void connection.connectSnap();
            }}
          >
            {walletLabels.snap}
          </Button>
        </div>
      )}
    </div>
  );
}
