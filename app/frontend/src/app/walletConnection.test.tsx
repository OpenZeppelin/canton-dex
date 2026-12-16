import { act, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { expect, it } from 'vitest';
import { createWalletConnectionForTest } from '../test/wallets';
import { useWalletConnection, WalletConnectionProvider } from './walletConnection';

function WalletStatus() {
  const { connection } = useWalletConnection();
  return <p>{connection.getSnapshot().connecting ? 'Waiting for wallet' : 'Wallet ready'}</p>;
}

it('hides the previous login’s wallet until the connection reports the new identity', () => {
  const connection = createWalletConnectionForTest('alice');
  connection.setSnapshot({ connecting: true });
  connection.setIdentity.mockImplementation(() => {});
  const createWorkspace = (identity: string | null) => (
    <StrictMode>
      <WalletConnectionProvider identity={identity} connection={connection}>
        <WalletStatus />
      </WalletConnectionProvider>
    </StrictMode>
  );
  const page = render(createWorkspace('alice'));
  expect(screen.getByText('Waiting for wallet')).toBeDefined();
  expect(connection.setIdentity).toHaveBeenLastCalledWith('alice');
  connection.dispose.mockClear();

  page.rerender(createWorkspace('bob'));
  expect(connection.setIdentity).toHaveBeenLastCalledWith('bob');
  expect(page.container.textContent).toBe('');
  act(() => {
    connection.setSnapshot({ identity: 'bob', connecting: false });
  });
  expect(screen.getByText('Wallet ready')).toBeDefined();

  page.rerender(createWorkspace(null));
  expect(connection.setIdentity).toHaveBeenLastCalledWith(null);
  expect(page.container.textContent).toBe('');
  page.unmount();
  expect(connection.dispose).toHaveBeenCalledOnce();
});
