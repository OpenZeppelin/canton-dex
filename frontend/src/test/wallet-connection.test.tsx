import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_POLL_MS } from '../app/polling';
import { DexProvider, type Session } from '../app/runtime';
import { WalletConnectionProvider, useWalletConnection } from '../app/walletConnection';
import { WalletAction } from '../features/wallet/WalletAction';
import { WalletError, type CantonWallet, type WalletConnectionStatus } from '../wallet/types';
import { testClient } from './clients';
import { TRADER } from './venue-fixtures';
import { testWallet } from './wallets';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function ConnectionState() {
  const { ready, status, checking, connecting, error, connect } = useWalletConnection();
  return (
    <>
      <output aria-label="Wallet status">{status}</output>
      <output aria-label="Wallet ready">{String(ready)}</output>
      <output aria-label="Wallet checking">{String(checking)}</output>
      <output aria-label="Wallet connecting">{String(connecting)}</output>
      <output aria-label="Connection error">{error?.message}</output>
      <button onClick={() => void connect().catch(() => {})}>Connect directly</button>
    </>
  );
}

function Actions() {
  return (
    <>
      <WalletAction>
        <button>Trade</button>
      </WalletAction>
      <WalletAction variant="outline">
        <button>Create position</button>
      </WalletAction>
      <ConnectionState />
    </>
  );
}

function workspace(wallet: CantonWallet | null, enabled = true) {
  return render(
    <WalletConnectionProvider wallet={wallet} enabled={enabled}>
      <Actions />
    </WalletConnectionProvider>,
  );
}

async function ready(value: boolean) {
  await waitFor(() => expect(screen.getByLabelText('Wallet ready')).toHaveTextContent(String(value)));
  await waitFor(() => expect(screen.getByLabelText('Wallet checking')).toHaveTextContent('false'));
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('shared wallet connection', () => {
  it('checks once for multiple action gates without opening the wallet', async () => {
    const status = vi.fn(() => Promise.resolve<WalletConnectionStatus>('connected'));
    const connect = vi.fn(() => Promise.resolve());
    workspace(testWallet({ status, connect }));
    await ready(true);
    expect(screen.getByRole('button', { name: 'Trade' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Create position' })).toBeEnabled();
    expect(status).toHaveBeenCalledTimes(1);
    expect(connect).not.toHaveBeenCalled();
  });

  it('keeps actions gated but allows connecting while the passive check is pending', async () => {
    const probe = deferred<WalletConnectionStatus>();
    workspace(testWallet({ status: () => probe.promise }));
    for (const button of screen.getAllByRole('button', { name: 'Connect wallet' })) {
      expect(button).toBeEnabled();
      expect(button).toHaveAttribute('aria-busy', 'false');
    }
    expect(screen.queryByRole('button', { name: 'Trade' })).not.toBeInTheDocument();
    await act(async () => {
      probe.resolve('disconnected');
      await probe.promise;
    });
    await ready(false);
    expect(screen.getAllByRole('button', { name: 'Connect wallet' })[0]).toBeEnabled();
  });

  it('connects only after a click, verifies permission and enables all gates', async () => {
    const connection = deferred<void>();
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('disconnected')
      .mockResolvedValueOnce('connected');
    const connect = vi.fn(() => connection.promise);
    workspace(testWallet({ status, connect }));
    await ready(false);
    expect(connect).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getAllByRole('button', { name: 'Connect wallet' })[0]!);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('false');
    for (const button of screen.getAllByRole('button', { name: 'Connect wallet' })) {
      expect(button).toBeDisabled();
    }
    await act(async () => {
      connection.resolve();
      await connection.promise;
    });
    await ready(true);
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('shares simultaneous connection requests and opens one prompt', async () => {
    const connection = deferred<void>();
    const connect = vi.fn(() => connection.promise);
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('disconnected')
      .mockResolvedValueOnce('connected');
    workspace(testWallet({ status, connect }));
    await ready(false);
    fireEvent.click(screen.getByRole('button', { name: 'Connect directly' }));
    fireEvent.click(screen.getByRole('button', { name: 'Connect directly' }));
    await act(async () => {});
    expect(connect).toHaveBeenCalledTimes(1);
    await act(async () => {
      connection.resolve();
      await connection.promise;
    });
    await ready(true);
  });

  it('shows a missing-wallet error only at the clicked gate', async () => {
    workspace(null);
    await ready(false);
    await userEvent.setup().click(screen.getAllByRole('button', { name: 'Connect wallet' })[0]!);
    expect(await screen.findByRole('alert')).toHaveTextContent('MetaMask Flask is required.');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByLabelText('Wallet status')).toHaveTextContent('missing');
  });

  it('keeps rejected permission disconnected and allows retry', async () => {
    const connect = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new WalletError('rejected', 'Connection rejected.'))
      .mockResolvedValueOnce(undefined);
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('disconnected')
      .mockResolvedValueOnce('connected');
    workspace(testWallet({ status, connect }));
    await ready(false);
    const user = userEvent.setup();
    await user.click(screen.getAllByRole('button', { name: 'Connect wallet' })[0]!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Connection rejected.');
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('false');
    await user.click(screen.getAllByRole('button', { name: 'Connect wallet' })[0]!);
    await ready(true);
    expect(screen.queryByText('Connection rejected.')).not.toBeInTheDocument();
  });

  it('requires a connected status after the request succeeds', async () => {
    workspace(
      testWallet({
        status: () => Promise.resolve('disconnected'),
        connect: () => Promise.resolve(),
      }),
    );
    await ready(false);
    await userEvent.setup().click(screen.getAllByRole('button', { name: 'Connect wallet' })[0]!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Wallet connection was not completed.');
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('false');
  });

  it('bounds verification after connection, ignores its late reply and allows retry', async () => {
    vi.useFakeTimers();
    const verification = deferred<WalletConnectionStatus>();
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('disconnected')
      .mockImplementationOnce(() => verification.promise)
      .mockResolvedValueOnce('connected');
    const connect = vi.fn(() => Promise.resolve());
    workspace(testWallet({ status, connect }));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Connect directly' }));
    await act(async () => {});
    expect(screen.getByLabelText('Wallet connecting')).toHaveTextContent('true');

    await act(() => vi.advanceTimersByTimeAsync(4_999));
    expect(screen.getByLabelText('Wallet connecting')).toHaveTextContent('true');
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByLabelText('Wallet connecting')).toHaveTextContent('false');
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('false');
    expect(screen.getByLabelText('Connection error')).toHaveTextContent('Wallet did not respond.');
    expect(screen.getAllByRole('button', { name: 'Connect wallet' })[0]).toBeEnabled();

    await act(async () => {
      verification.resolve('connected');
      await verification.promise;
    });
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('false');
    fireEvent.click(screen.getByRole('button', { name: 'Connect directly' }));
    await act(async () => {});
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('true');
    expect(screen.getByLabelText('Connection error')).toBeEmptyDOMElement();
    expect(connect).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenCalledTimes(3);
  });

  it('leaves wallet approval open until the reader responds before starting the verification deadline', async () => {
    vi.useFakeTimers();
    const approval = deferred<void>();
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('disconnected')
      .mockResolvedValueOnce('connected');
    workspace(testWallet({ status, connect: () => approval.promise }));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Connect directly' }));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByLabelText('Wallet connecting')).toHaveTextContent('true');
    expect(screen.getByLabelText('Connection error')).toBeEmptyDOMElement();
    expect(status).toHaveBeenCalledOnce();

    await act(async () => {
      approval.resolve();
      await approval.promise;
    });
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('true');
    expect(screen.getByLabelText('Wallet connecting')).toHaveTextContent('false');
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('cancels a connection verification deadline when its workspace unmounts', async () => {
    vi.useFakeTimers();
    const verification = deferred<WalletConnectionStatus>();
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('disconnected')
      .mockImplementationOnce(() => verification.promise);
    const view = workspace(testWallet({ status, connect: () => Promise.resolve() }));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Connect directly' }));
    await act(async () => {});
    expect(vi.getTimerCount()).toBe(2);

    view.unmount();
    await act(async () => {});
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      verification.resolve('connected');
      await verification.promise;
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('detects revoked permission on focus and on return to the tab', async () => {
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('connected')
      .mockResolvedValueOnce('disconnected')
      .mockResolvedValueOnce('connected');
    workspace(testWallet({ status }));
    await ready(true);
    fireEvent(window, new Event('focus'));
    await ready(false);
    fireEvent(document, new Event('visibilitychange'));
    await ready(true);
    expect(status).toHaveBeenCalledTimes(3);
  });

  it('refreshes visible tabs every minute and stops when unmounted', async () => {
    vi.useFakeTimers();
    const status = vi.fn<() => Promise<WalletConnectionStatus>>().mockResolvedValue('connected');
    const view = workspace(testWallet({ status }));
    await act(async () => {});
    await act(() => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS / 2));
    expect(status).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS / 2));
    expect(status).toHaveBeenCalledTimes(2);
    view.unmount();
    await act(() => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('owns no polling timer while hidden and refreshes immediately on return', async () => {
    vi.useFakeTimers();
    const status = vi.fn<() => Promise<WalletConnectionStatus>>().mockResolvedValue('connected');
    workspace(testWallet({ status }));
    await act(async () => {});
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
    await act(() => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));
    fireEvent(window, new Event('focus'));
    expect(status).toHaveBeenCalledTimes(1);

    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    fireEvent(window, new Event('focus'));
    await act(async () => {});
    expect(status).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('waits for visibility before starting its first passive check', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const status = vi.fn<() => Promise<WalletConnectionStatus>>().mockResolvedValue('connected');
    workspace(testWallet({ status }));
    await act(async () => {});
    expect(status).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(screen.getByLabelText('Wallet checking')).toHaveTextContent('false');

    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {});
    expect(status).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('true');
    expect(vi.getTimerCount()).toBe(1);
  });

  it('cancels a hidden passive check and ignores its late failure', async () => {
    vi.useFakeTimers();
    const pending = deferred<WalletConnectionStatus>();
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('connected')
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValueOnce('connected');
    workspace(testWallet({ status }));
    await act(async () => {});
    fireEvent(window, new Event('focus'));
    expect(screen.getByLabelText('Wallet checking')).toHaveTextContent('true');
    expect(vi.getTimerCount()).toBe(2);

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {});
    expect(screen.getByLabelText('Wallet checking')).toHaveTextContent('false');
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('true');
    expect(screen.getByLabelText('Connection error')).toBeEmptyDOMElement();

    await act(() => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));
    await act(async () => pending.reject(new Error('Late passive failure.')));
    expect(status).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(screen.getByLabelText('Connection error')).toBeEmptyDOMElement();

    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {});
    expect(status).toHaveBeenCalledTimes(3);
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('true');
    expect(vi.getTimerCount()).toBe(1);
  });

  it('preserves explicit approval and verification when the wallet hides the tab', async () => {
    vi.useFakeTimers();
    const approval = deferred<void>();
    const verification = deferred<WalletConnectionStatus>();
    const connect = vi.fn(() => approval.promise);
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('disconnected')
      .mockImplementationOnce(() => verification.promise);
    workspace(testWallet({ status, connect }));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Connect directly' }));
    await act(async () => {});

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    await act(() => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));
    expect(vi.getTimerCount()).toBe(0);
    expect(screen.getByLabelText('Wallet connecting')).toHaveTextContent('true');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledTimes(1);

    await act(async () => {
      approval.resolve();
      await approval.promise;
    });
    expect(status).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(2);
    visibility.mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(1);
    expect(screen.getByLabelText('Wallet connecting')).toHaveTextContent('true');
    expect(screen.getByLabelText('Connection error')).toBeEmptyDOMElement();

    await act(async () => {
      verification.resolve('connected');
      await verification.promise;
    });
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('true');
    expect(screen.getByLabelText('Wallet connecting')).toHaveTextContent('false');
    expect(screen.getByLabelText('Connection error')).toBeEmptyDOMElement();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not keep a connected state after a failed passive RPC', async () => {
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('connected')
      .mockRejectedValueOnce(new Error('Wallet unavailable.'));
    workspace(testWallet({ status }));
    await ready(true);
    fireEvent(window, new Event('focus'));
    await ready(false);
    expect(screen.getByLabelText('Connection error')).toHaveTextContent('Wallet unavailable.');
    expect(screen.queryByRole('button', { name: 'Trade' })).not.toBeInTheDocument();
  });

  it('retains an active action while a refresh is still pending', async () => {
    const probe = deferred<WalletConnectionStatus>();
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('connected')
      .mockImplementationOnce(() => probe.promise);
    workspace(testWallet({ status }));
    await ready(true);
    fireEvent(window, new Event('focus'));
    expect(screen.getByRole('button', { name: 'Trade' })).toBeInTheDocument();
    await act(async () => {
      probe.resolve('connected');
      await probe.promise;
    });
    await ready(true);
  });

  it('ignores an older passive result after a new connection', async () => {
    const oldProbe = deferred<WalletConnectionStatus>();
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('disconnected')
      .mockImplementationOnce(() => oldProbe.promise)
      .mockResolvedValueOnce('connected');
    workspace(testWallet({ status, connect: () => Promise.resolve() }));
    await ready(false);
    fireEvent(window, new Event('focus'));
    fireEvent.click(screen.getByRole('button', { name: 'Connect directly' }));
    await ready(true);
    await act(async () => {
      oldProbe.resolve('disconnected');
      await oldProbe.promise;
    });
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('true');
  });

  it('accepts an explicit Connect click while the focus check is pending', async () => {
    const focusCheck = deferred<WalletConnectionStatus>();
    const connect = vi.fn(() => Promise.resolve());
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('disconnected')
      .mockImplementationOnce(() => focusCheck.promise)
      .mockResolvedValueOnce('connected');
    workspace(testWallet({ status, connect }));
    await ready(false);
    fireEvent(window, new Event('focus'));
    expect(screen.getByLabelText('Wallet checking')).toHaveTextContent('true');
    const button = screen.getAllByRole('button', { name: 'Connect wallet' })[0]!;
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('aria-busy', 'false');
    await userEvent.setup().click(button);
    await ready(true);
    expect(connect).toHaveBeenCalledTimes(1);
    await act(async () => {
      focusCheck.resolve('disconnected');
      await focusCheck.promise;
    });
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('true');
  });

  it('bounds a hung initial check and ignores its eventual connected result', async () => {
    vi.useFakeTimers();
    const check = deferred<WalletConnectionStatus>();
    const connect = vi.fn(() => Promise.resolve());
    workspace(testWallet({ status: () => check.promise, connect }));
    expect(screen.getByLabelText('Wallet checking')).toHaveTextContent('true');
    expect(screen.getAllByRole('button', { name: 'Connect wallet' })[0]).toBeEnabled();
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.getByLabelText('Wallet checking')).toHaveTextContent('false');
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('false');
    expect(screen.getByLabelText('Connection error')).toHaveTextContent('Wallet did not respond.');
    expect(connect).not.toHaveBeenCalled();
    await act(async () => {
      check.resolve('connected');
      await check.promise;
    });
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('false');
    expect(screen.queryByRole('button', { name: 'Trade' })).not.toBeInTheDocument();
  });

  it('drops a previously connected state when a refresh exceeds the deadline', async () => {
    vi.useFakeTimers();
    const check = deferred<WalletConnectionStatus>();
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockResolvedValueOnce('connected')
      .mockImplementationOnce(() => check.promise);
    workspace(testWallet({ status }));
    await act(async () => {});
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('true');
    fireEvent(window, new Event('focus'));
    await act(() => vi.advanceTimersByTimeAsync(4_999));
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('true');
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByLabelText('Wallet checking')).toHaveTextContent('false');
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('false');
    await act(async () => {
      check.resolve('connected');
      await check.promise;
    });
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('false');
  });

  it('accepts an explicit Connect click before the initial passive check resolves', async () => {
    const check = deferred<WalletConnectionStatus>();
    const connect = vi.fn(() => Promise.resolve());
    const status = vi
      .fn<() => Promise<WalletConnectionStatus>>()
      .mockImplementationOnce(() => check.promise)
      .mockResolvedValueOnce('connected');
    workspace(testWallet({ status, connect }));
    await userEvent.setup().click(screen.getAllByRole('button', { name: 'Connect wallet' })[0]!);
    await ready(true);
    expect(connect).toHaveBeenCalledTimes(1);
    await act(async () => {
      check.resolve('disconnected');
      await check.promise;
    });
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('true');
  });

  it('keeps a visible Connect label with a contextual accessible name and size', async () => {
    render(
      <WalletConnectionProvider wallet={null} enabled>
        <WalletAction size="sm" aria-label="Connect wallet to trade BTC / USDC">
          <button>Trade</button>
        </WalletAction>
      </WalletConnectionProvider>,
    );
    const button = screen.getByRole('button', { name: 'Connect wallet to trade BTC / USDC' });
    expect(button).toHaveTextContent('Connect wallet');
    expect(button).toHaveAttribute('data-size', 'sm');
  });

  it('does not reuse permission from a replaced wallet or its late response', async () => {
    const oldProbe = deferred<WalletConnectionStatus>();
    const oldWallet = testWallet({ status: () => oldProbe.promise });
    const view = workspace(oldWallet);
    const replacement = testWallet({ status: () => Promise.resolve('disconnected') });
    view.rerender(
      <WalletConnectionProvider wallet={replacement} enabled>
        <Actions />
      </WalletConnectionProvider>,
    );
    await ready(false);
    await act(async () => {
      oldProbe.resolve('connected');
      await oldProbe.promise;
    });
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('false');
  });

  it('stops a pending connection from verifying or publishing in a replacement session', async () => {
    const oldConnection = deferred<void>();
    const oldStatus = vi.fn<() => Promise<WalletConnectionStatus>>().mockResolvedValue('disconnected');
    const view = workspace(testWallet({ status: oldStatus, connect: () => oldConnection.promise }));
    await ready(false);
    fireEvent.click(screen.getByRole('button', { name: 'Connect directly' }));
    await act(async () => {});
    view.rerender(
      <WalletConnectionProvider wallet={testWallet({ status: () => Promise.resolve('disconnected') })} enabled>
        <Actions />
      </WalletConnectionProvider>,
    );
    await ready(false);
    await act(async () => {
      oldConnection.resolve();
      await oldConnection.promise;
    });
    expect(oldStatus).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Wallet ready')).toHaveTextContent('false');
  });

  it('does not show a rejected connection from a replaced wallet at the new gate', async () => {
    const oldConnection = deferred<void>();
    const view = workspace(
      testWallet({
        status: () => Promise.resolve('disconnected'),
        connect: () => oldConnection.promise,
      }),
    );
    await ready(false);
    await userEvent.setup().click(screen.getAllByRole('button', { name: 'Connect wallet' })[0]!);
    view.rerender(
      <WalletConnectionProvider wallet={testWallet({ status: () => Promise.resolve('disconnected') })} enabled>
        <Actions />
      </WalletConnectionProvider>,
    );
    await ready(false);
    await act(async () => {
      oldConnection.reject(new WalletError('rejected', 'Old connection rejected.'));
      await oldConnection.promise.catch(() => {});
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Connection error')).toBeEmptyDOMElement();
  });

  it('does not open a queued prompt after the workspace unmounts', async () => {
    const connect = vi.fn(() => Promise.resolve());
    const view = workspace(testWallet({ status: () => Promise.resolve('disconnected'), connect }));
    await ready(false);
    fireEvent.click(screen.getByRole('button', { name: 'Connect directly' }));
    view.unmount();
    await act(async () => {});
    expect(connect).not.toHaveBeenCalled();
  });

  it('stops passive reads and bypasses gates for non-wallet workspaces', async () => {
    const status = vi.fn<() => Promise<WalletConnectionStatus>>().mockResolvedValue('connected');
    const connect = vi.fn(() => Promise.resolve());
    workspace(testWallet({ status, connect }), false);
    await ready(true);
    fireEvent(window, new Event('focus'));
    expect(status).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it.each(['demo', 'operator'] as const)('DexProvider bypasses wallet checks in %s sessions', async (mode) => {
    const status = vi.fn<() => Promise<WalletConnectionStatus>>().mockResolvedValue('connected');
    const session: Session = {
      mode: mode === 'demo' ? 'demo' : 'keycloak',
      current: { ...TRADER, role: mode === 'operator' ? 'OPERATOR' : 'TRADER' },
      loading: false,
    };
    render(
      <DexProvider client={testClient({})} session={session} wallet={testWallet({ status })}>
        <Actions />
      </DexProvider>,
    );
    await ready(true);
    expect(status).not.toHaveBeenCalled();
  });
});
