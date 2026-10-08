/** Small runtime guards for evidence read independently from SQL and Canton. */
export function record(
  value: unknown,
  what = "value",
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${what} is not an object`);
  return value as Record<string, unknown>;
}

export function at(value: unknown, ...path: string[]): unknown {
  return path.reduce<unknown>(
    (item, name) => record(item, path.join("."))[name],
    value,
  );
}

export function text(value: unknown, ...path: string[]): string {
  const result = path.length ? at(value, ...path) : value;
  if (typeof result !== "string")
    throw new Error(`${path.join(".") || "value"} is not text`);
  return result;
}

export function items(value: unknown, ...path: string[]): unknown[] {
  const result = path.length ? at(value, ...path) : value;
  if (!Array.isArray(result))
    throw new Error(`${path.join(".") || "value"} is not an array`);
  return result as unknown[];
}
