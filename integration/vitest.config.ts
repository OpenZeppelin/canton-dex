import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./runtime/wait-backend.ts"],
    include: ["scenarios/**/*.test.ts"],
    exclude: [
      ...configDefaults.exclude,
      "tools/**",
      "runtime/**",
      ".artifacts/**",
      ".state/**",
    ],
    reporters: ["default", "junit", "./runtime/require-executed-tests.ts"],
    outputFile: {
      junit:
        process.env.INTEGRATION_REPORT_PATH ?? ".artifacts/local/junit.xml",
    },
    poolOptions: { forks: { singleFork: true } },
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
    passWithNoTests: false,
  },
});
