import { setTimeout as delay } from "node:timers/promises";

export interface WaitOptions {
  timeoutMs?: number;
  pollMs?: number;
  label?: string;
  /** Earliest read time; waiting still counts toward timeoutMs. */
  notBefore?: string;
}

export function diagnostic(value: unknown): string {
  return (
    JSON.stringify(value, (key, item: unknown) =>
      /token|secret|password|private[_-]?key|signature|preparedtransaction|multihash/i.test(
        key,
      )
        ? "[redacted]"
        : typeof item === "bigint"
          ? item.toString()
          : item,
    )?.slice(0, 4_000) ?? String(value)
  );
}

/** Read failures are real failures; only an observed pending state is polled. */
export async function eventually<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  options: WaitOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 90_000;
  const pollMs = options.pollMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  const notBefore =
    options.notBefore === undefined ? 0 : Date.parse(options.notBefore);
  if (!Number.isFinite(notBefore))
    throw new Error("Polling notBefore must be a valid timestamp");
  let observed = false;
  let lastState: T | undefined;
  const timeoutError = () =>
    new Error(
      `${options.label ?? "Condition"} did not complete within ${timeoutMs} ms; last state: ${observed ? diagnostic(lastState) : "[no state observed]"}`,
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError()), timeoutMs);
  });
  const poll = async (): Promise<T> => {
    for (;;) {
      if (Date.now() >= deadline) throw timeoutError();
      const waitMs = notBefore - Date.now();
      if (waitMs > 0) {
        await delay(Math.min(waitMs, Math.max(1, deadline - Date.now())));
        continue;
      }
      const value = await read();
      lastState = value;
      observed = true;
      if (Date.now() >= deadline) throw timeoutError();
      if (accept(value)) return value;
      await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  };
  try {
    return await Promise.race([poll(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Keep a ten-second signing margin above the real API's thirty-second minimum. */
export const RECOVERY_DEADLINE_SECONDS = 40;

export function secondsFromNow(seconds: number): string {
  return new Date(Math.floor(Date.now() / 1_000) * 1_000 + seconds * 1_000)
    .toISOString()
    .replace(/\.000Z$/, "Z");
}
