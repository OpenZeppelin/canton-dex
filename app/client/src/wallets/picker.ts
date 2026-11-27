import { CANTON_ANNOUNCE_PROVIDER_EVENT, CANTON_REQUEST_PROVIDER_EVENT } from '@canton-network/core-types';

const DISCOVERY_WINDOW_MS = 300;

type Extension = { kind: 'extension'; id: string; target: string | NonNullable<Window['canton']> };
export type CantonWalletSelection = Extension | { kind: 'gateway'; url: string; pickerWindow: Window };

async function announcedWallets() {
  const wallets = new Map<string, { id: string; name: string; target: string }>();
  const announce = (event: Event) => {
    const info = (event as CustomEvent<unknown>).detail;
    if (
      !info ||
      typeof info !== 'object' ||
      !('id' in info) ||
      typeof info.id !== 'string' ||
      !info.id ||
      !('name' in info) ||
      typeof info.name !== 'string' ||
      !info.name ||
      wallets.has(info.id)
    )
      return;
    const target = 'target' in info && typeof info.target === 'string' && info.target ? info.target : info.id;
    wallets.set(info.id, { id: info.id, name: info.name, target });
  };
  window.addEventListener(CANTON_ANNOUNCE_PROVIDER_EVENT, announce);
  try {
    window.dispatchEvent(new CustomEvent(CANTON_REQUEST_PROVIDER_EVENT));
    await new Promise((resolve) => setTimeout(resolve, DISCOVERY_WINDOW_MS));
  } finally {
    window.removeEventListener(CANTON_ANNOUNCE_PROVIDER_EVENT, announce);
  }
  return wallets;
}

/** Opens the dApp SDK wallet picker without restoring or connecting a previous session. */
export async function selectCantonWallet(
  defaultGatewayUrl: string,
  signal?: AbortSignal,
): Promise<CantonWalletSelection | undefined> {
  if (signal?.aborted) return;
  // Reserve the SDK's named popup during the click. Its picker and the selected gateway login share it.
  const pickerWindow = window.open('', 'wallet-popup', 'popup,width=400,height=600');
  if (!pickerWindow) throw new Error('Allow popups to choose a Canton wallet.');
  const closed = () => pickerWindow.closed;
  const close = () => {
    pickerWindow.close();
  };
  signal?.addEventListener('abort', close, { once: true });
  // The SDK checks origin. Only this browsing context may supply this wizard's selection.
  const fromPicker = (event: MessageEvent<unknown>) => {
    const data = event.data;
    if (
      data &&
      typeof data === 'object' &&
      'messageType' in data &&
      data.messageType === 'SPLICE_WALLET_PICKER_RESULT' &&
      event.origin === window.location.origin &&
      event.source !== pickerWindow
    )
      event.stopImmediatePropagation();
  };
  window.addEventListener('message', fromPicker, signal ? { capture: true, signal } : true);
  let transferred = false;
  try {
    const [{ ExtensionAdapter, RemoteAdapter }, { pickWallet }, wallets] = await Promise.all([
      import('@canton-network/dapp-sdk'),
      import('@canton-network/core-wallet-ui-components'),
      announcedWallets(),
    ]);
    if (closed()) return;
    const targets = new Map<string, Extension['target']>();
    const entries = [...wallets.values()].map(({ id, name, target }) => {
      const adapter = new ExtensionAdapter({ providerId: 'browser:ext:' + id, name, target });
      targets.set(adapter.providerId, target);
      return adapter.getInfo();
    });
    if (!entries.length && window.canton?.request) {
      const adapter = new ExtensionAdapter({ name: 'Canton wallet' });
      targets.set(adapter.providerId, window.canton);
      entries.push(adapter.getInfo());
    }
    if (defaultGatewayUrl)
      entries.push(new RemoteAdapter({ name: 'Wallet Gateway', rpcUrl: defaultGatewayUrl }).getInfo());
    const selected = await pickWallet(entries);
    if (signal?.aborted) return;
    if (selected.type === 'remote' && selected.url) {
      if (closed()) return;
      transferred = true;
      return { kind: 'gateway', url: selected.url, pickerWindow };
    }
    const target = targets.get(selected.providerId);
    if (selected.type === 'browser' && target) return { kind: 'extension', id: selected.providerId, target };
    throw new Error('This wallet is no longer available. Choose a wallet again.');
  } catch (error) {
    if (!closed() && !signal?.aborted) throw error;
  } finally {
    window.removeEventListener('message', fromPicker, true);
    signal?.removeEventListener('abort', close);
    if (!transferred && !signal?.aborted && !closed()) close();
  }
}
