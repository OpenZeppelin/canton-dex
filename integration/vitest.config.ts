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
    reporters: ["verbose", "./runtime/require-executed-tests.ts"],
    silent: "passed-only",
    poolOptions: { forks: { singleFork: true } },
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
    passWithNoTests: false,
  },
});
