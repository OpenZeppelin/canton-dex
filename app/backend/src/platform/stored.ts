import { JsonNumber, object, text } from './request.js';

function parseJson(json: string): unknown {
  return JSON.parse(json, (_key, value: unknown, context?: { source: string }) =>
    typeof value === 'number' && context ? new JsonNumber(context.source) : value,
  );
}

/**
 * Decodes a stored JSON column with `read` and the request field readers, keeping each number's
 * literal. A failure or a null result is a server error, never a client error.
 */
export function stored<T>(column: string, json: string, read: (value: unknown) => T | null): T {
  try {
    const value = read(parseJson(json));
    if (value !== null) return value;
  } catch (error) {
    throw new Error(`Stored ${column} is invalid`, { cause: error });
  }
  throw new Error(`Stored ${column} is missing`);
}

/** A value that stored JSON must have; `stored` reports its absence as invalid stored data. */
export function present<T>(value: T | null, field: string): T {
  if (value === null) throw new Error(`Missing ${field}`);
  return value;
}

/** A required stored text field, with the scalar coercions of `text`. */
export function storedText(value: unknown): string {
  return present(text(value), 'text');
}

/** Returns the stored object if all required keys are present. Additional keys are allowed. */
export function storedObject(value: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> {
  const fields = present(object(value), 'object');
  const missing = keys.find((key) => !(key in fields));
  if (missing !== undefined) throw new Error(`Missing ${missing}`);
  return fields;
}
