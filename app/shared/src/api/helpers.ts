import { Type } from '@sinclair/typebox';
import type { LiquidityRequestTerms, LiquidityWalletCommand } from './liquidity-requests.js';

export const createNonBlank = (maxLength: number) => Type.String({ maxLength, pattern: '\\S' });
const maxSignatureCharacters = 100;
export const walletSignature = createNonBlank(maxSignatureCharacters);
const maxContractIdCharacters = 500;
/** A contract ID, such as a pool ID, in a schema. */
export const contractIdText = Type.String({
  maxLength: maxContractIdCharacters,
  pattern: String.raw`^(?=\s*\S)[^\u0000]+$`,
});

export interface DisclosedContract {
  templateId: string;
  contractId: string;
  createdEventBlob: string;
}

/** The CIP-0112 registry accepts an empty choice context and metadata. */
export function createEmptyRegistryArgs() {
  return { context: { values: {} }, meta: { values: {} } };
}

export function createPoolRequestExercise<Inputs extends object>(
  { grantTemplateId: templateId, grantContractId: contractId, configCid }: LiquidityWalletCommand,
  choice: string,
  terms: LiquidityRequestTerms,
  inputs: Inputs,
) {
  return { ExerciseCommand: { templateId, contractId, choice, choiceArgument: { ...inputs, configCid, terms } } };
}

/** A ledger timestamp as Unix-epoch microseconds, preserving precision beyond Date.parse. */
export function toTimestampMicros(instant: string): bigint {
  const fraction = /\.(\d+)/.exec(instant)?.[1] ?? '';
  const remainingMicros = BigInt(fraction.padEnd(6, '0').slice(3, 6));
  return BigInt(Date.parse(instant)) * 1000n + remainingMicros;
}
