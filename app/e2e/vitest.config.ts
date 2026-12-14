import { configDefaults, defineConfig } from 'vitest/config';

const restartScenarios = ['settlement-restart.e2e.test.ts'];

// The scenarios run in parallel against the one running stack, each settling on its own traders and pools. Two files
// run at a time, each a few scenarios at a time: the backend's rate limit is per address and every scenario shares it,
// and the participant runs out of memory under more. The scenario that restarts the backend runs alone, after them.
export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 120_000,
    maxWorkers: 2,
    maxConcurrency: 4,
    projects: [
      {
        extends: true,
        test: {
          name: 'scenarios',
          exclude: [...configDefaults.exclude, ...restartScenarios],
          sequence: { groupOrder: 0 },
        },
      },
      { extends: true, test: { name: 'restart', include: restartScenarios, sequence: { groupOrder: 1 } } },
    ],
  },
});
