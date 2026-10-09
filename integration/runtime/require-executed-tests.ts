import { writeSync } from "node:fs";
import { relative } from "node:path";
import { styleText } from "node:util";
import type { Reporter, TestCase, TestModule } from "vitest/node";

// A separate descriptor carries test metadata; verbose diagnostics stay private.
function progress(line: string): void {
  if (process.env.INTEGRATION_PROGRESS_FD === "3") writeSync(3, `${line}\n`);
}

function testName(test: TestCase): string {
  return `${relative(process.cwd(), test.module.moduleId)} > ${test.fullName}`;
}

/** An invalid phase or selection must never turn into a green, empty run. */
export default class RequireExecutedTests implements Reporter {
  onTestModuleStart(module: TestModule): void {
    progress(` RUN ${relative(process.cwd(), module.moduleId)}`);
  }

  onTestCaseReady(test: TestCase): void {
    progress(` ${styleText("cyan", "RUN")} ${testName(test)}`);
  }

  onTestCaseResult(test: TestCase): void {
    const state = test.result().state;
    const symbol =
      state === "passed"
        ? styleText("green", "✓")
        : state === "failed"
          ? styleText("red", "×")
          : styleText("yellow", "↓");
    progress(
      ` ${symbol} ${testName(test)} ${Math.round(test.diagnostic()?.duration ?? 0)}ms`,
    );
  }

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
