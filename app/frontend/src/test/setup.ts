import { createDexClient } from '@canton-dex/client';
import { createPartyWizard, createWalletConnection } from '@canton-dex/client/wallets';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import { createClientForTest } from './client';
import { createPartyWizardForTest, createWalletConnectionForTest } from './wallets';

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
  vi.mocked(createDexClient).mockReset().mockImplementation(createClientForTest);
  vi.mocked(createWalletConnection).mockReset().mockImplementation(createWalletConnectionForTest);
  vi.mocked(createPartyWizard)
    .mockReset()
    .mockImplementation(() => createPartyWizardForTest());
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
