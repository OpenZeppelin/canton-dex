import { Type, type Static } from '@sinclair/typebox';
import { createNonBlank } from './helpers.js';

/** A token amount as decimal text. A Daml `Decimal` has more digits than a JavaScript number can hold. */
export const DECIMAL = /^(?:0|[1-9]\d{0,27})(?:\.\d{1,10})?$/;

/** The amount as integer units of 10^-10, for exact comparison and addition. */
export function decimalToUnits(amount: string): bigint {
  const [whole = '', fraction = ''] = amount.split('.');
  return BigInt(whole + fraction.padEnd(10, '0'));
}

export function unitsToDecimal(units: bigint): string {
  const digits = String(units).padStart(11, '0');
  return `${digits.slice(0, -10)}.${digits.slice(-10)}`.replace(/\.?0+$/, '');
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
