import assert from "node:assert/strict";

const SCALE = 10n ** 10n;

function scaledUnits(value: string, scale: number): bigint {
  const match = new RegExp(`^(-?)(\\d+)(?:\\.(\\d{1,${scale}}))?$`).exec(value);
  if (!match) throw new Error(`Invalid decimal amount: ${value}`);
  const fraction = (match[3] ?? "").padEnd(scale, "0");
  return (
    (match[1] === "-" ? -1n : 1n) *
    (BigInt(match[2]!) * 10n ** BigInt(scale) + BigInt(fraction))
  );
}

/** Independent exact Numeric 10 arithmetic; no product pricing functions. */
export const units = (value: string): bigint => scaledUnits(value, 10);

/** Multiplying two Numeric 10 reserves produces an exact decimal with up to 20 fraction digits. */
export const invariantUnits = (value: string): bigint => scaledUnits(value, 20);

export function amount(value: bigint): string {
  const sign = value < 0n ? "-" : "";
  const absolute = value < 0n ? -value : value;
  const fraction = (absolute % SCALE)
    .toString()
    .padStart(10, "0")
    .replace(/0+$/, "");
  return `${sign}${absolute / SCALE}${fraction ? `.${fraction}` : ""}`;
}

export const plus = (left: string, right: string): string =>
  amount(units(left) + units(right));
export const minus = (left: string, right: string): string =>
  amount(units(left) - units(right));
export function expectAmount(actual: string, expected: string): void {
  assert.equal(units(actual), units(expected), `${actual} equals ${expected}`);
}
