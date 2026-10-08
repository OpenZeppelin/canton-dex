/** Drain independent actions before propagating failures and closing their context. */
export async function completeTogether<
  const T extends readonly Promise<unknown>[],
>(actions: T) {
  const results = await Promise.allSettled(actions);
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length)
    throw new AggregateError(failures, "Concurrent actions failed");
  return Promise.all(actions);
}
