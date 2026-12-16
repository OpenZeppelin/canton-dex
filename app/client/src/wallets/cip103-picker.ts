import { CANTON_ANNOUNCE_PROVIDER_EVENT, CANTON_REQUEST_PROVIDER_EVENT } from '@canton-network/core-types';
import { isNonempty } from './helpers.js';

const DISCOVERY_WINDOW_MS = 300;
// The dApp SDK picks these names: its popup window, the message that carries the choice, and the
// provider ID of a wallet extension.
const SDK_POPUP_NAME = 'wallet-popup';
const PICKER_RESULT_MESSAGE_TYPE = 'SPLICE_WALLET_PICKER_RESULT';
const EXTENSION_PROVIDER_ID_PREFIX = 'browser:ext:';

type Extension = { kind: 'extension'; id: string; target: string | NonNullable<Window['canton']> };
export type Cip103WalletChoice = Extension | { kind: 'gateway'; url: string; pickerWindow: Window };

async function listAnnouncedWallets() {
  const wallets = new Map<string, { id: string; name: string; target: string }>();
  const onAnnounce = (event: Event) => {
    const info = (event as CustomEvent<Record<string, unknown> | null>).detail;
    if (!info || typeof info !== 'object') return;
    const { id, name, target } = info;
    if (isNonempty(id) && isNonempty(name) && !wallets.has(id)) {
      wallets.set(id, { id, name, target: isNonempty(target) ? target : id });
    }
  };
  window.addEventListener(CANTON_ANNOUNCE_PROVIDER_EVENT, onAnnounce);
  try {
    window.dispatchEvent(new CustomEvent(CANTON_REQUEST_PROVIDER_EVENT));
    await new Promise((resolve) => setTimeout(resolve, DISCOVERY_WINDOW_MS));
  } finally {
    window.removeEventListener(CANTON_ANNOUNCE_PROVIDER_EVENT, onAnnounce);
  }
  return wallets;
}

/** Opens the dApp SDK wallet picker without restoring or connecting a previous session. */
export async function pickCip103Wallet(
  defaultGatewayUrl: string,
  signal?: AbortSignal,
): Promise<Cip103WalletChoice | undefined> {
  if (signal?.aborted) return;
  // Reserve the SDK's named popup during the click. Its picker and the selected gateway login share it.
  const pickerWindow = window.open('', SDK_POPUP_NAME, 'popup,width=400,height=600');
  if (!pickerWindow) throw new Error('Allow popups to choose a CIP-0103 wallet.');
  const isClosed = () => pickerWindow.closed;
  const close = () => {
    pickerWindow.close();
  };
  signal?.addEventListener('abort', close, { once: true });
  // The SDK checks origin. Only this browsing context may supply this wizard's selection.
  const onPickerMessage = (event: MessageEvent<unknown>) => {
    const data = event.data;
    if (
      data &&
      typeof data === 'object' &&
      'messageType' in data &&
      data.messageType === PICKER_RESULT_MESSAGE_TYPE &&
      event.origin === window.location.origin &&
      event.source !== pickerWindow
    )
      event.stopImmediatePropagation();
  };
  window.addEventListener('message', onPickerMessage, signal ? { capture: true, signal } : true);
  let transferred = false;
  try {
    const [{ ExtensionAdapter, RemoteAdapter }, { pickWallet }, wallets] = await Promise.all([
      import('@canton-network/dapp-sdk'),
      import('@canton-network/core-wallet-ui-components'),
      listAnnouncedWallets(),
    ]);
    if (isClosed()) return;
    const targets = new Map<string, Extension['target']>();
    const entries = [...wallets.values()].map(({ id, name, target }) => {
      const adapter = new ExtensionAdapter({ providerId: EXTENSION_PROVIDER_ID_PREFIX + id, name, target });
      targets.set(adapter.providerId, target);
      return adapter.getInfo();
    });
    if (!entries.length && window.canton?.request) {
      const adapter = new ExtensionAdapter({ name: 'CIP-0103 wallet' });
      targets.set(adapter.providerId, window.canton);
      entries.push(adapter.getInfo());
    }
    if (defaultGatewayUrl)
      entries.push(new RemoteAdapter({ name: 'Wallet Gateway', rpcUrl: defaultGatewayUrl }).getInfo());
    const selected = await pickWallet(entries);
    if (signal?.aborted) return;
    if (selected.type === 'remote' && selected.url) {
      if (isClosed()) return;
      transferred = true;
      return { kind: 'gateway', url: selected.url, pickerWindow };
    }
    const target = targets.get(selected.providerId);
    if (selected.type === 'browser' && target) return { kind: 'extension', id: selected.providerId, target };
    throw new Error('This wallet is no longer available. Choose a wallet again.');
  } catch (error) {
    if (!isClosed() && !signal?.aborted) throw error;
  } finally {
    window.removeEventListener('message', onPickerMessage, true);
    signal?.removeEventListener('abort', close);
    if (!transferred && !signal?.aborted && !isClosed()) close();
  }
}

/**
 * Builds the wallet for the trader's choice in the picker, loading its transport on demand. An abort
 * before the wallet exists closes the Gateway's picker window and throws.
 */
export async function createCip103Wallet(
  choice: Cip103WalletChoice,
  gatewayUrl: string | undefined,
  signal: AbortSignal,
) {
  if (choice.kind === 'gateway') {
    const { createGatewayWallet } = await import('./gateway-wallet.js');
    if (signal.aborted) choice.pickerWindow.close();
    signal.throwIfAborted();
    return createGatewayWallet(choice.url, gatewayUrl, choice.pickerWindow);
  }
  const { createExtensionWallet } = await import('./extension-wallet.js');
  signal.throwIfAborted();
  return createExtensionWallet(choice.target);
}
