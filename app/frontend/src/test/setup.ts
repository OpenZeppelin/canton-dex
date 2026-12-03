import { createDexClient } from '@canton-dex/client';
import { createPartyWizard, createWalletConnection } from '@canton-dex/client/wallets';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import { clientForTest } from './client';
import { partyWizardForTest, walletConnectionForTest } from './wallets';

vi.mock(import('@canton-dex/client'), async (original) => ({
  ...(await original()),
  createDexClient: vi.fn(),
}));

vi.mock(import('@canton-dex/client/wallets'), async (original) => ({
  ...(await original()),
  createPartyWizard: vi.fn(),
  createWalletConnection: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(createDexClient).mockReset().mockImplementation(clientForTest);
  vi.mocked(createWalletConnection).mockReset().mockImplementation(walletConnectionForTest);
  vi.mocked(createPartyWizard)
    .mockReset()
    .mockImplementation(() => partyWizardForTest());
});

// Radix measures its checkbox inputs; jsdom does not observe layout changes.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  },
);

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
});
