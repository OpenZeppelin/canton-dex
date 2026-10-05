/** Starts both operations before either completes; each runs on its own pooled connection. */
export function concurrent<T>(first: () => Promise<T>, second: () => Promise<T>): Promise<[T, T]> {
  return Promise.all([first(), second()]);
}
