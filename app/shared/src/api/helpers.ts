import { Type } from '@sinclair/typebox';

export const createNonBlank = (maxLength: number) => Type.String({ maxLength, pattern: '\\S' });
const maxSignatureCharacters = 100;
export const walletSignature = createNonBlank(maxSignatureCharacters);

export interface DisclosedContract {
  templateId: string;
  contractId: string;
  createdEventBlob: string;
}

/** A ledger timestamp as Unix-epoch microseconds, preserving precision beyond Date.parse. */
export function toTimestampMicros(instant: string): bigint {
  const fraction = /\.(\d+)/.exec(instant)?.[1] ?? '';
  const remainingMicros = BigInt(fraction.padEnd(6, '0').slice(3, 6));
  return BigInt(Date.parse(instant)) * 1000n + remainingMicros;
}
