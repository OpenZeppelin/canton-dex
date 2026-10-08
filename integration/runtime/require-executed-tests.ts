import type { Reporter, TestModule } from "vitest/node";

/** An invalid phase or selection must never turn into a green, empty run. */
export default class RequireExecutedTests implements Reporter {
  onTestRunEnd(modules: readonly TestModule[]): void {
    const executed = modules.some((module) =>
      [...module.children.allTests()].some(
        (test) => test.result().state !== "skipped",
      ),
    );
    if (!executed) {
      console.error("No integration test executed");
      process.exitCode = 1;
    }
  }
}
