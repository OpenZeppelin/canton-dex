/**
 * Field readers for request bodies and stored JSON. Each reader returns null for a missing or null
 * value, accepts the scalar forms it names and throws InvalidRequest for other values.
 */
import { InvalidRequest } from './errors.js';

/** A number from stored JSON with its source literal, so no digit is lost before validation. */
export class JsonNumber {
  constructor(readonly literal: string) {}
}

const STRICT_UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?)?$/;
const INTEGER = /^[+-]?\d+$/;
const UUID_WIDTHS = [8, 4, 4, 4, 12];

/** Reads an object field, rejecting arrays and scalar values. */
export function object(value: unknown): Readonly<Record<string, unknown>> | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value) || value instanceof JsonNumber) throw new InvalidRequest();
  return value as Record<string, unknown>;
}

/** Reads each array entry with `item`; entry errors propagate. */
export function list<T>(value: unknown, item: (element: unknown) => T): T[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw new InvalidRequest();
  return value.map(item);
}

/** Reads a string field, also accepting numbers and booleans as text. */
export function text(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (value instanceof JsonNumber) return value.literal;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  throw new InvalidRequest();
}

/** Reads a signed 64-bit integer from a safe integer, an integer literal or an integer string. */
export function long(value: unknown): bigint | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  const literal = value instanceof JsonNumber ? value.literal : typeof value === 'string' ? value.trim() : '';
  if (!INTEGER.test(literal)) throw new InvalidRequest();
  const parsed = BigInt(literal);
  if (BigInt.asIntN(64, parsed) !== parsed) throw new InvalidRequest();
  return parsed;
}

/** Reads a boolean, a case-insensitive "true" or "false" with optional whitespace, or an integer (0 is false). */
export function bool(value: unknown): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && /^(true|false)$/i.test(value.trim())) return value.trim().toLowerCase() === 'true';
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value !== 0;
  if (value instanceof JsonNumber && INTEGER.test(value.literal)) return BigInt(value.literal) !== 0n;
  throw new InvalidRequest();
}

/** Reads a UUID in the strict 36-character form or as 24 characters of Base64. Empty text returns null. */
export function uuid(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new InvalidRequest();
  if (STRICT_UUID.test(value)) return value.toLowerCase();
  const hex = value.length === 24 && BASE64.test(value) ? Buffer.from(value, 'base64').toString('hex') : '';
  if (hex.length !== 32) throw new InvalidRequest();
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** Reads an enum constant by its exact name, or by its ordinal as an integer or a digit string. */
export function enumeration<T extends string>(value: unknown, names: readonly T[]): T | null {
  if (value === undefined || value === null) return null;
  const digits = typeof value === 'string' && /^\d+$/.test(value) ? value : '';
  const literal = value instanceof JsonNumber ? value.literal : digits;
  const ordinal = typeof value === 'number' ? value : INTEGER.test(literal) ? Number(literal) : -1;
  const found = names.find((name) => name === value) ?? names[ordinal];
  if (found === undefined) throw new InvalidRequest();
  return found;
}

/**
 * Reads a path UUID of at most 36 characters with five dash-separated hexadecimal parts. Each part
 * must fit a signed 64-bit integer and keeps only its field width, in canonical lowercase form.
 */
export function pathUuid(value: string): string {
  const parts = value.split('-');
  if (value.length > 36 || parts.length !== 5) throw new InvalidRequest();
  return UUID_WIDTHS.map((width, index) => {
    const digits = /^\+?([0-9a-fA-F]+)$/.exec(parts[index] ?? '')?.[1];
    if (digits === undefined || BigInt(`0x${digits}`) >= 2n ** 63n) throw new InvalidRequest();
    return digits.padStart(width, '0').slice(-width).toLowerCase();
  }).join('-');
}

/** Checks for at least one UTF-16 code unit above U+0020 (`!` to U+FFFF); text with only lower code units is blank. */
export function notBlank(value: string | null): value is string {
  return value !== null && /[!-\uffff]/.test(value);
}
