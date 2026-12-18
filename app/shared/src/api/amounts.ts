import { Type, type Static } from '@sinclair/typebox';
import { createNonBlank } from './helpers.js';

/** A token amount as decimal text. A Daml `Decimal` has more digits than a JavaScript number can hold. */
export const DAML_DECIMAL_PLACES = 10;
/** The largest Daml `Decimal` in units of 10^-10: 28 integer digits and 10 decimal places. */
export const MAX_DECIMAL_UNITS = 10n ** 38n - 1n;
const DECIMAL_DIGITS = String.raw`(?:0|[1-9]\d{0,27})(?:\.\d{1,${DAML_DECIMAL_PLACES}})?`;
export const DECIMAL = new RegExp(`^${DECIMAL_DIGITS}$`);
export const POSITIVE_DECIMAL = new RegExp(String.raw`^(?!0(?:\.0+)?$)${DECIMAL_DIGITS}$`);
/** A positive token amount in a schema. */
export const positiveAmount = Type.String({ pattern: POSITIVE_DECIMAL.source });
/** A token's decimal places in a schema, at most those of a Daml `Decimal`. */
export const tokenPrecision = Type.Integer({ minimum: 0, maximum: DAML_DECIMAL_PLACES });

export function isPositiveDecimal(amount: string): boolean {
  return POSITIVE_DECIMAL.test(amount);
}

/** Whether the amount is positive and at least the minimum, as the pool checks what a request receives. */
export function isAtLeastMinimum(amount: string, minimum: string): boolean {
  return isPositiveDecimal(amount) && decimalToUnits(amount) >= decimalToUnits(minimum);
}

/** The amount as integer units of 10^-10, for exact comparison and addition. */
export function decimalToUnits(amount: string): bigint {
  const [whole = '', fraction = ''] = amount.split('.');
  return BigInt(whole + fraction.padEnd(DAML_DECIMAL_PLACES, '0'));
}

/** Whether two decimal texts are the same amount, as `1.0` and `1` are. */
export function isSameAmount(left: string, right: string): boolean {
  return decimalToUnits(left) === decimalToUnits(right);
}

/** Whether a token can have this many decimal places: a whole number from 0 to the Daml decimal places. */
export function isTokenPrecision(places: number): boolean {
  return Number.isInteger(places) && places >= 0 && places <= DAML_DECIMAL_PLACES;
}

/** Whether the amount is decimal text that a token with this many decimals can carry exactly. */
export function isQuantized(amount: string, decimals: number): boolean {
  return DECIMAL.test(amount) && decimalToUnits(amount) % 10n ** BigInt(DAML_DECIMAL_PLACES - decimals) === 0n;
}

export function unitsToDecimal(units: bigint, decimalPlaces = DAML_DECIMAL_PLACES): string {
  if (decimalPlaces === 0) return String(units);
  const digits = String(units).padStart(decimalPlaces + 1, '0');
  return `${digits.slice(0, -decimalPlaces)}.${digits.slice(-decimalPlaces)}`.replace(/\.?0+$/, '');
}

/** An amount above the largest Daml `Decimal`, on which the pool's arithmetic aborts its transaction. */
export class DecimalRangeError extends RangeError {}

/** The units as decimal text, or a `DecimalRangeError` when they are more than a Daml `Decimal` holds. */
export function toDamlDecimal(units: bigint): string {
  if (units > MAX_DECIMAL_UNITS) throw new DecimalRangeError('The amount is above the largest Daml Decimal');
  return unitsToDecimal(units);
}

export const TokenAmount = Type.Object(
  { instrumentId: createNonBlank(100), amount: Type.String({ pattern: DECIMAL.source }) },
  { additionalProperties: false },
);

export type TokenAmount = Static<typeof TokenAmount>;

/** The amounts as one line of text, such as `10 BASE, 2.5 QUOTE`. */
export function formatAmounts(amounts: readonly TokenAmount[]): string {
  return amounts.map(({ amount, instrumentId }) => `${amount} ${instrumentId}`).join(', ');
}
