import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

class LocalNetSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const sorted = await super.sort(files);
    // Swap settlement moves the demo price that the other scenarios use.
    const movesSeedPrice = ({ moduleId }: TestSpecification) => Number(moduleId.endsWith('/swap-requests.e2e.test.ts'));
    return sorted.toSorted((left, right) => movesSeedPrice(left) - movesSeedPrice(right));
  }
}

// Every scenario talks to the one running LocalNet stack, so the files run one after another.
export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    sequence: { sequencer: LocalNetSequencer },
  },
});
