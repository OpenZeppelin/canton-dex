import { status } from '@grpc/grpc-js';
import { decimalToUnits, unitsToDecimal, type DisclosedContract } from '@canton-dex/shared';
import type { LedgerCommonSchemas } from '@canton-network/wallet-sdk';

export type JsonObject = Record<string, unknown>;

/** Canton fixes ledger time at preparation for choices that call getTime. Allow time to sequence the submission. */
export const signingWindowMs = 45_000;

/** The synchronizer's default ledger time record time tolerance: Canton records a transaction within this of its ledger time. */
export const ledgerTimeToleranceMs = 60_000;

/** Narrows an untyped contract payload field to an object; arrays and scalars are rejected. */
export function requireObject(value: unknown): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Expected an object in the contract payload');
  return value as JsonObject;
}

/** Narrows an untyped contract payload field to a list. */
export function requireList(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected a list in the contract payload');
  return value;
}

/** Narrows an untyped contract payload field to a nonempty string. */
export function requireText(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('Expected a nonempty string in the contract payload');
  return value;
}

type DisclosureFields = Pick<LedgerCommonSchemas['CreatedEvent'], keyof DisclosedContract>;

export function toDisclosedContract({ contractId, templateId, createdEventBlob }: DisclosureFields): DisclosedContract {
  return { contractId, templateId, createdEventBlob: requireText(createdEventBlob) };
}

const INVALID_TIMESTAMP_MESSAGE = 'Invalid ledger timestamp';

/** Parses an RFC 3339 UTC timestamp with up to nine fraction digits. */
export function parseEpochNanos(timestamp: string): bigint {
  const [, seconds, fraction = ''] = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(timestamp) ?? [];
  if (!seconds) throw new Error(INVALID_TIMESTAMP_MESSAGE);
  const date = new Date(seconds + 'Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== seconds) {
    throw new Error(INVALID_TIMESTAMP_MESSAGE);
  }
  return BigInt(date.getTime()) * 1_000_000n + BigInt(fraction.padEnd(9, '0'));
}

/** Reads a `Decimal` payload field, written without its trailing zeros. */
export function parseDecimal(value: unknown): string {
  return unitsToDecimal(decimalToUnits(requireText(value)));
}

/** Caches a successful load until restart. If the load fails, the next call tries again. */
export function createCachedLoader<T>(load: () => Promise<T>): () => Promise<T> {
  let loading: Promise<T> | undefined;
  return () =>
    (loading ??= load().catch((error: unknown) => {
      loading = undefined;
      throw error;
    }));
}

/** Decodes nonempty canonical base64, with or without padding. Other inputs return undefined. */
export function decodeBase64Strict(encoded: string): Buffer | undefined {
  const decoded = Buffer.from(encoded, 'base64');
  const canonical = decoded.toString('base64');
  return decoded.length && (encoded === canonical || encoded === canonical.replace(/=+$/, '')) ? decoded : undefined;
}

/** SDK calls can reject with a Canton error body. Each field still needs a type or value check. */
export function parseCantonError(error: unknown): { code?: unknown; cause?: unknown; grpcCodeValue?: unknown } {
  return typeof error === 'object' && error !== null ? error : {};
}

/** Whether the participant has no events for the contract: the reader never saw it, or it was pruned. */
export function isContractEventsNotFound(error: unknown): boolean {
  return parseCantonError(error).code === 'CONTRACT_EVENTS_NOT_FOUND';
}

/** Only canonical gRPC status values are safe to copy from the participant error into logs. */
export function getLedgerErrorStatus(error: unknown): string {
  const { grpcCodeValue, code } = parseCantonError(error);
  const value = grpcCodeValue ?? code;
  for (const [name, number] of Object.entries(status)) {
    if (typeof number === 'number' && (number === value || name === value)) return name;
  }
  return 'UNKNOWN';
}

/** Only an explicit rejection is conclusive: a lost reply, or a repeat, can hide a commit. */
export const toLedgerRejection = (cause: unknown) =>
  getLedgerErrorStatus(cause) === 'INVALID_ARGUMENT' ? { cause } : undefined;

const firstSubmissionRejections = ['INVALID_ARGUMENT', 'FAILED_PRECONDITION', 'NOT_FOUND'];

/**
 * The first submission of a command ID has no earlier attempt that could commit, so Canton's refusal is final: a Daml
 * assertion answers `FAILED_PRECONDITION` and a spent or archived input contract `NOT_FOUND`.
 */
export function toFirstSubmissionRejection(cause: unknown) {
  const status = getLedgerErrorStatus(cause);
  const { code } = parseCantonError(cause);
  if (code === 'UPDATE_NOT_FOUND') return undefined;
  if (status === 'ABORTED' && (code === 'PARTICIPANT_BACKPRESSURE' || code === 'LOCAL_VERDICT_LOCKED_CONTRACTS'))
    return { cause };
  return firstSubmissionRejections.includes(status) ? { cause } : undefined;
}
