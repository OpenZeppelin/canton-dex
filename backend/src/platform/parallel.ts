/**
 * Runs independent work together and drains every task before exposing a failure.
 * Callers can then safely release locks or close resources in their finally block.
 */
export async function completeTogether<const T extends readonly unknown[]>(
  tasks: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const settled = await Promise.allSettled(tasks);
  for (const result of settled) {
    if (result.status === 'rejected') throw result.reason;
  }
  return Promise.all(tasks);
}
