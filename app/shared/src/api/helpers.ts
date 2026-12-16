import { Type } from '@sinclair/typebox';

export const createNonBlank = (maxLength: number) => Type.String({ maxLength, pattern: '\\S' });
const maxSignatureCharacters = 100;
export const walletSignature = createNonBlank(maxSignatureCharacters);
const maxContractIdCharacters = 500;
/** A contract ID, such as a pool ID, in a schema. */
export const contractIdText = Type.String({
  maxLength: maxContractIdCharacters,
  pattern: String.raw`^(?=\s*\S)[^\u0000]+$`,
});

/** The scheme the participant hashes a prepared transaction with. A wallet recomputes the hash with it before signing. */
export const PREPARED_TRANSACTION_HASHING_SCHEME = 'HASHING_SCHEME_VERSION_V3';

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
