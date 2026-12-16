// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { CANTON_ANNOUNCE_PROVIDER_EVENT, CANTON_REQUEST_PROVIDER_EVENT } from '@canton-network/core-types';
import { pickCip103Wallet } from './cip103-picker.js';

const gateway = 'http://localhost:2975/api/v0/dapp';

function createPopup() {
  const win = {
    closed: false,
    location: { href: '' },
    focus: vi.fn(),
    waitForPicker() {
      return vi.waitFor(() => {
        expect(this.location.href).toBe('blob:wallet-picker');
      });
    },
    close() {
      this.closed = true;
    },
  };
  const open = vi.spyOn(window, 'open').mockReturnValue(win as unknown as Window);
  return { win, open };
}

function choose(source: unknown, providerId: string, walletType: string, url?: string) {
  const event = new MessageEvent('message', {
    origin: window.location.origin,
    data: { messageType: 'SPLICE_WALLET_PICKER_RESULT', name: providerId, providerId, walletType, url },
  });
  Object.defineProperty(event, 'source', { value: source });
  window.dispatchEvent(event);
}

beforeAll(async () => {
  await Promise.all([import('@canton-network/dapp-sdk'), import('@canton-network/core-wallet-ui-components')]);
});

beforeEach(() => {
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL() {
        return 'blob:wallet-picker';
      }
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([gateway, 'https://wallet.example/api/v0/dapp'])(
  'hands the picker popup to the chosen gateway %s',
  async (url) => {
    const { win, open } = createPopup();
    const result = pickCip103Wallet(gateway);
    expect(open).toHaveBeenCalledWith('', 'wallet-popup', expect.any(String));
    await win.waitForPicker();
    expect(window.localStorage.getItem('splice_wallet_picker_entries')).toContain(gateway);
    choose(window, 'remote:other', 'remote', 'https://unselected.example');
    choose(win, 'remote:' + url, 'remote', url);
    expect(await result).toEqual({ kind: 'gateway', url, pickerWindow: win });
    expect(open.mock.calls.every(([, name]) => name === 'wallet-popup')).toBe(true);
    expect(win.closed).toBe(false);
    win.close();
  },
);

it('routes the selected announcement to its target and closes the picker', async () => {
  const { win } = createPopup();
  const announce = (id: string, target: string) => {
    window.dispatchEvent(new CustomEvent(CANTON_ANNOUNCE_PROVIDER_EVENT, { detail: { id, name: id, target } }));
  };
  window.addEventListener(
    CANTON_REQUEST_PROVIDER_EVENT,
    () => {
      announce('first', 'first-target');
      announce('second', 'chosen-target');
      announce('second', 'duplicate');
    },
    { once: true },
  );
  const result = pickCip103Wallet('');
  await win.waitForPicker();
  choose(win, 'browser:ext:second', 'browser');
  win.close();
  expect(await result).toEqual({ kind: 'extension', id: 'browser:ext:second', target: 'chosen-target' });
  expect(win.closed).toBe(true);
});

it('returns the injected provider without connecting it during selection', async () => {
  const { win, open } = createPopup();
  const provider = { request: vi.fn() };
  vi.stubGlobal('canton', provider);
  open.mockReturnValueOnce(null);
  await expect(pickCip103Wallet('')).rejects.toThrow('Allow popups to choose a CIP-0103 wallet.');
  const result = pickCip103Wallet('');
  await win.waitForPicker();
  choose(win, 'browser', 'browser');
  expect(await result).toEqual({ kind: 'extension', id: 'browser', target: provider });
  expect(provider.request).not.toHaveBeenCalled();
  expect(win.closed).toBe(true);
});

it.each(['close', 'abort'])('cancels the active picker on %s', async (action) => {
  const { win } = createPopup();
  const controller = new AbortController();
  const result = pickCip103Wallet(gateway, controller.signal);
  await win.waitForPicker();
  if (action === 'close') win.close();
  else controller.abort();
  expect(await result).toBeUndefined();
  expect(win.closed).toBe(true);
});

it('accepts a selection from the next picker immediately after cancelling the previous one', async () => {
  vi.useFakeTimers();
  const first = createPopup();
  const controller = new AbortController();
  const cancelled = pickCip103Wallet(gateway, controller.signal);
  await first.win.waitForPicker();
  controller.abort();

  const next = createPopup();
  const selected = vi.fn();
  const active = pickCip103Wallet(gateway).then(selected);
  await next.win.waitForPicker();
  choose(first.win, 'remote:old', 'remote', 'https://old.example');
  choose(next.win, 'remote:' + gateway, 'remote', gateway);
  await vi.advanceTimersByTimeAsync(500);

  expect(await cancelled).toBeUndefined();
  expect(selected).toHaveBeenCalledExactlyOnceWith({ kind: 'gateway', url: gateway, pickerWindow: next.win });
  expect(next.win.closed).toBe(false);
  next.win.close();
  await active;
});
