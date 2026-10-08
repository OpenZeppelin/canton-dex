import { required } from "../tools/support/auth.js";
import { eventually } from "../tools/support/eventually.js";

export default async function waitForBackend(): Promise<void> {
  const url = new URL(
    "/actuator/health/readiness",
    required("DEX_TEST_BASE_URL"),
  );
  const timeoutMs = 30_000;
  const deadline = Date.now() + timeoutMs;
  await eventually(
    async () => {
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(
            Math.max(1, Math.min(2_000, deadline - Date.now())),
          ),
        });
        await response.body?.cancel();
        return { ready: response.ok, httpStatus: response.status };
      } catch (error) {
        return {
          ready: false,
          httpStatus: "unreachable",
          error: error instanceof Error ? error.name : "request failed",
        };
      }
    },
    (state) => state.ready,
    { timeoutMs, pollMs: 250, label: "Backend readiness" },
  );
  console.log("Backend readiness confirmed");
}
