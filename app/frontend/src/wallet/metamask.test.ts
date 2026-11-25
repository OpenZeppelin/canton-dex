import { createHash, webcrypto } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createMetaMaskWallet } from './metamask';
import { MIN_SNAP_VERSION, SNAP_ID, SNAP_VERSION_RANGE } from './snap';
import { WalletError } from './types';

const installed = { id: SNAP_ID, version: MIN_SNAP_VERSION, blocked: false, enabled: true };
const failureModes = [
  (cause: unknown): Promise<never> => { throw cause; },
  async (cause: unknown): Promise<never> => {
    await Promise.resolve();
    throw cause;
  },
];

function flask(snaps: unknown = {}) {
  const listeners = new Map<string, Set<() => void>>();
  const provider = {
    isMetaMask: true,
    request: vi.fn<(args: { method: string; params?: unknown }) => Promise<unknown>>()
      .mockImplementation(({ method }) => {
        if (method === 'web3_clientVersion') return Promise.resolve('MetaMask/v13-flask');
        if (method === 'wallet_getSnaps') return Promise.resolve(snaps);
        if (method === 'wallet_requestSnaps') return Promise.resolve({ [SNAP_ID]: installed });
        return Promise.reject(new Error(`Unexpected wallet request: ${method}`));
      }),
    on: vi.fn((event: string, listener: () => void) => {
      const callbacks = listeners.get(event) ?? new Set();
      callbacks.add(listener);
      listeners.set(event, callbacks);
    }),
    removeListener: vi.fn((event: string, listener: () => void) => { listeners.get(event)?.delete(listener); }),
  };
  vi.stubGlobal('ethereum', provider);
  return { provider, emit: (event: string) => { listeners.get(event)?.forEach((listener) => { listener(); }); } };
}

afterEach(() => { vi.unstubAllGlobals(); });

it('reports a missing wallet passively and explains it when selected', async () => {
  vi.stubGlobal('ethereum', undefined);
  const wallet = createMetaMaskWallet();
  expect(await wallet.status()).toBe('missing');
  await expect(wallet.connect()).rejects.toMatchObject({ kind: 'missing' });
  const { provider } = flask();
  for (const fail of failureModes) {
    provider.request.mockImplementation(() => fail(new Error('No version')));
    expect(await wallet.status()).toBe('missing');
    await expect(wallet.connect()).rejects.toMatchObject({ kind: 'missing' });
  }
});

it('rejects ordinary MetaMask and impersonating injected wallets', async () => {
  const { provider } = flask();
  provider.request.mockResolvedValue('MetaMask/v13');
  await expect(createMetaMaskWallet().connect()).rejects.toMatchObject({ kind: 'missing' });
  vi.stubGlobal('ethereum', { ...provider, isRabby: true });
  provider.request.mockClear();
  await expect(createMetaMaskWallet().connect()).rejects.toMatchObject({ kind: 'missing' });
  expect(provider.request).not.toHaveBeenCalled();
});

it('prefers announced Flask and reuses its compatible Snap without an installation prompt', async () => {
  const { provider } = flask({ [SNAP_ID]: installed });
  const otherWallet = vi.fn();
  vi.stubGlobal('ethereum', { isMetaMask: true, isRabby: true, request: otherWallet });
  const announce = () => {
    window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
      detail: { info: { rdns: 'io.metamask.flask' }, provider },
    }));
  };
  window.addEventListener('eip6963:requestProvider', announce);
  try {
    const wallet = createMetaMaskWallet();
    expect(await wallet.status()).toBe('connected');
    await wallet.connect();
    expect(otherWallet).not.toHaveBeenCalled();
    expect(provider.request.mock.calls.some(([request]) => request.method === 'wallet_requestSnaps')).toBe(false);
  } finally {
    window.removeEventListener('eip6963:requestProvider', announce);
  }
});

it('requests the required Snap once without exporting keys or signing', async () => {
  const { provider } = flask();
  await createMetaMaskWallet().connect();
  expect(provider.request.mock.calls.map(([request]) => request)).toEqual([
    { method: 'web3_clientVersion' },
    { method: 'wallet_getSnaps' },
    { method: 'wallet_requestSnaps', params: { [SNAP_ID]: { version: SNAP_VERSION_RANGE } } },
  ]);
});

it('checks the exported key and passes the original topology hash to the selected Snap key', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const publicKey = Buffer.from('3056301006072a8648ce3d020106052b8104000a03420004' +
    '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
    '483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8', 'hex');
  const fingerprint = '1220' + createHash('sha256').update(Buffer.from([0, 0, 0, 12])).update(publicKey).digest('hex');
  const digest = Buffer.from('1220' + 'ab'.repeat(32), 'hex');
  const signature = Buffer.from('3006020101020102', 'hex');
  const wallet = createMetaMaskWallet();
  const { provider } = flask();
  const reply = (value: unknown) => provider.request.mockResolvedValueOnce('MetaMask/flask').mockResolvedValueOnce(value);

  reply({ spkiDer: publicKey.toString('hex'), fingerprint });
  await expect(wallet.publicKey(7)).resolves.toEqual({ publicKey: publicKey.toString('base64'), fingerprint });
  reply({ derSignature: '0x' + signature.toString('hex'), fingerprint });
  await expect(wallet.signTopology(digest.toString('base64'), 7)).resolves.toEqual({ signature: signature.toString('base64'), fingerprint });
  expect(provider.request.mock.calls.filter(([call]) => call.method === 'wallet_invokeSnap').map(([call]) => call.params)).toEqual([
    { snapId: SNAP_ID, request: { method: 'canton_getPublicKey', params: { keyIndex: 7 } } },
    { snapId: SNAP_ID, request: { method: 'canton_signTopology', params: { keyIndex: 7, hash: '0x' + digest.toString('hex') } } },
  ]);
  provider.request.mockClear();
  await expect(wallet.publicKey(-1)).rejects.toMatchObject({ kind: 'response' });
  await expect(wallet.signTopology(Buffer.alloc(34).toString('base64'), 7)).rejects.toMatchObject({ kind: 'response' });
  expect(provider.request).not.toHaveBeenCalled();
  reply({ spkiDer: publicKey.toString('hex'), fingerprint: '1220' + '00'.repeat(32) });
  await expect(wallet.publicKey(7)).rejects.toMatchObject({ kind: 'response' });
  reply({ derSignature: 'abcd', fingerprint });
  await expect(wallet.signTopology(digest.toString('base64'), 7)).rejects.toMatchObject({ kind: 'response' });
  provider.request.mockResolvedValueOnce('MetaMask/flask').mockRejectedValueOnce({ data: { message: 'User rejected topology signing' } });
  await expect(wallet.signTopology(digest.toString('base64'), 7)).rejects.toMatchObject({ kind: 'rejected' });
});

it.each([
  { ...installed, version: '1.0.0' },
  { ...installed, version: 'not-a-version' },
  { ...installed, blocked: true },
  { ...installed, blocked: undefined },
  { ...installed, enabled: false },
  { ...installed, enabled: undefined },
  { ...installed, id: 'npm:another-snap' },
  { ...installed, error: { message: 'Installation denied' } },
])('rejects an unusable Snap response: %j', async (entry) => {
  const { provider } = flask({ [SNAP_ID]: entry });
  const wallet = createMetaMaskWallet();
  expect(await wallet.status()).toBe('disconnected');
  await expect(wallet.connect()).rejects.toMatchObject({ kind: 'snap' });
  expect(provider.request.mock.calls.some(([request]) => request.method === 'wallet_requestSnaps')).toBe(false);
});

it('classifies failed Snap requests and preserves existing WalletErrors', async () => {
  const { provider } = flask();
  const wallet = createMetaMaskWallet();
  for (const { method, cause, kind } of [
    { method: 'wallet_getSnaps', cause: new Error('Provider failed'), kind: 'snap' },
    { method: 'wallet_requestSnaps', cause: { code: 4001, message: 'User rejected the request' }, kind: 'rejected' },
    { method: 'wallet_getSnaps', cause: new WalletError('response', 'Already classified'), kind: 'response' },
  ]) {
    for (const fail of failureModes) {
      provider.request.mockResolvedValueOnce('MetaMask/flask');
      if (method === 'wallet_requestSnaps') provider.request.mockResolvedValueOnce({});
      provider.request.mockImplementationOnce(() => fail(cause));
      if (cause instanceof WalletError) await expect(wallet.connect()).rejects.toBe(cause);
      else await expect(wallet.connect()).rejects.toMatchObject({ name: 'WalletError', kind, cause });
    }
  }
});

it('rejects a malformed Snap installation result', async () => {
  const { provider } = flask();
  provider.request.mockResolvedValueOnce('MetaMask/flask').mockResolvedValueOnce({}).mockResolvedValueOnce(null);
  await expect(createMetaMaskWallet().connect()).rejects.toMatchObject({ kind: 'response' });
});

it('removes all account, network, and disconnect listeners', async () => {
  const { provider, emit } = flask();
  const changed = vi.fn();
  const unsubscribe = await createMetaMaskWallet().subscribe(changed);
  for (const event of ['accountsChanged', 'chainChanged', 'disconnect']) emit(event);
  expect(changed).toHaveBeenCalledTimes(3);
  unsubscribe();
  for (const event of ['accountsChanged', 'chainChanged', 'disconnect']) emit(event);
  expect(changed).toHaveBeenCalledTimes(3);
  expect(provider.removeListener).toHaveBeenCalledTimes(3);
});
