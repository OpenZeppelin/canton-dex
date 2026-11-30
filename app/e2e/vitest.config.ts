import { defineConfig } from 'vitest/config';

// Every scenario talks to the one running LocalNet stack, so the files run one after another.
export default defineConfig({
  test: { testTimeout: 120_000, hookTimeout: 120_000, fileParallelism: false },
});
