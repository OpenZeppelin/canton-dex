import type { Reporter, TestModule } from 'vitest/node';

/** Fails the run when there are no tests or every test is skipped. */
export default class RequireExecutedTests implements Reporter {
  onTestRunEnd(testModules: readonly TestModule[]): void {
    const executed = testModules.some((module) =>
      [...module.children.allTests()].some((test) => test.result().state !== 'skipped'),
    );
    if (!executed) {
      console.error('No test executed');
      process.exitCode = 1;
    }
  }
}
