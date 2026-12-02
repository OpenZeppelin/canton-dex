import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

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
