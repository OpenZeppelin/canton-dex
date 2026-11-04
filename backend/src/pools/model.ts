import { createHash } from 'node:crypto';
import type { StaticDecode } from 'typebox';
import { storedNullableText, storedObject, storedText } from '../platform/stored.js';
import { numericUnits, sameNumeric } from '../platform/decimal.js';
import { CodedFailure, InvalidRequest, validateField } from '../platform/errors.js';
import { isBreakingWhitespace } from '../platform/request.js';
import { Instrument, sameInstrument, type RegisteredInstrument } from '../tokens/model.js';

export const ReserveAccount = storedObject({ owner: storedText, provider: storedNullableText, id: storedText });
export type ReserveAccount = StaticDecode<typeof ReserveAccount>;

const PAIR = { dvv: storedText, baseInstrumentId: Instrument, quoteInstrumentId: Instrument };

/** Proposal authority, instrument pair and fee in whole basis points. */
export const ProposalTerms = storedObject({ ...PAIR, feeBps: storedText });
export type ProposalTerms = StaticDecode<typeof ProposalTerms>;

/** Pool settings and reserves, with decimals stored as ledger Numeric 10 text. */
export const Terms = storedObject({
  ...PAIR,
  baseAccount: ReserveAccount,
  quoteAccount: ReserveAccount,
  lpTokenInstrumentId: Instrument,
  feeBps: storedText,
  baseReserve: storedText,
  quoteReserve: storedText,
  lpTokenSupply: storedText,
  initialRatio: storedText,
});
export type Terms = StaticDecode<typeof Terms>;

/** POST /v1/admin/pool-proposals. */
export interface CreateProposal extends Omit<ProposalTerms, 'dvv'> {
  readonly name: string;
}

/** The server-selected factory and parties, with the venue's registered instruments. */
export interface Options {
  readonly factoryId: string;
  readonly dvv: string;
  readonly venueOperator: string;
  readonly instruments: readonly RegisteredInstrument[];
}

export interface PoolAcceptanceOptions {
  readonly allocationFactories: readonly { readonly contractId: string; readonly templateId: string }[];
  readonly settlementFactories: readonly { readonly contractId: string; readonly templateId: string }[];
}

export const PROPOSAL_STATUSES = [
  'SUBMITTING',
  'PENDING',
  'CREATED',
  'REJECTED',
  'WITHDRAWN',
  'UNRESOLVED',
  'FAILED',
] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export interface Proposal {
  readonly proposalId: string;
  readonly name: string;
  readonly settings: ProposalTerms;
  readonly status: ProposalStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly proposedBy: string;
  readonly proposalCid: string | null;
  readonly factoryId: string;
  readonly poolId: string | null;
  readonly updateId: string | null;
  readonly error: string | null;
  readonly decisionPending: boolean;
}

/** A DVV decision. Ratios are positive Numeric 10 values in quote tokens per base token. */
export type PoolDecision =
  | {
      readonly action: 'accept';
      readonly initialRatio: string;
      readonly lpAllocationFactory: string;
      readonly lpSettlementFactory: string;
    }
  | { readonly action: 'reject' };

/** A persisted DVV decision, including an accepted pool awaiting its initial settlement grant. */
export interface PendingDecision {
  readonly proposal: Proposal;
  readonly decision: PoolDecision;
  readonly beginOffset: bigint;
}

/** Pool API response with the current configuration and state contract IDs. */
export interface PoolDetail {
  readonly poolId: string;
  readonly name: string;
  readonly paused: boolean;
  readonly pausedAt: string | null;
  readonly settings: Terms;
  readonly configId: string;
  readonly stateId: string;
  readonly packageId: string;
  readonly createdAt: string | null;
  readonly updatedAt: string;
}

/** A pool as the ledger shows it; the store sets `updatedAt` when it saves the pool. */
export type LedgerPool = Omit<PoolDetail, 'updatedAt' | 'paused' | 'pausedAt'>;

/** A proposal awaiting command or decision confirmation from ledger history. */
export interface PendingProposal {
  readonly proposal: Proposal;
  readonly commandId: string;
  readonly beginOffset: bigint;
}

/** Hashes the instrument pair independently of order for its unique pool or pending-proposal claim. */
export function pairKey(base: Instrument, quote: Instrument): string {
  const identities = [`${base.admin}\n${base.id}`, `${quote.admin}\n${quote.id}`].sort();
  return createHash('sha256').update(identities.join('\n'), 'utf8').digest('hex');
}

export function proposalOf(terms: Terms): ProposalTerms {
  return {
    dvv: terms.dvv,
    baseInstrumentId: terms.baseInstrumentId,
    quoteInstrumentId: terms.quoteInstrumentId,
    feeBps: terms.feeBps,
  };
}

/** Compares the DVV, ordered instruments and numeric fee, ignoring fee text scale. */
export function sameProposalTerms(left: ProposalTerms, right: ProposalTerms): boolean {
  return (
    left.dvv === right.dvv &&
    sameInstrument(left.baseInstrumentId, right.baseInstrumentId) &&
    sameInstrument(left.quoteInstrumentId, right.quoteInstrumentId) &&
    sameNumeric(left.feeBps, right.feeBps)
  );
}

const DECIMAL = /^(?:0|[1-9][0-9]{0,27})(?:\.[0-9]{1,10})?$/;
const UNIT = 10n ** 10n;
const MAX_FEE_BPS = 10_000n * UNIT;
/**
 * Requires a nonempty identifier containing more than breaking whitespace. Characters up to
 * U+0020 cannot appear at either end; controls U+0000 to U+001F and U+007F to U+009F are forbidden.
 */
function validIdentifier(value: string): boolean {
  if (value.length === 0 || value.charCodeAt(0) <= 0x20 || value.charCodeAt(value.length - 1) <= 0x20) return false;
  let blank = true;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
    if (!isBreakingWhitespace(code)) blank = false;
  }
  return !blank;
}

function invalid(reason: string): never {
  throw new InvalidRequest(reason);
}

/** Parses a nonnegative decimal with up to 28 integer and 10 fractional digits into Numeric 10 units. */
export function decimal(value: string): bigint {
  if (!DECIMAL.test(value)) invalid('Invalid decimal');
  return numericUnits(value);
}

/**
 * Validates identifiers without trimming, distinct registered instruments and whole basis points
 * below 10000. The returned terms use the venue's DVV as their authority.
 */
export function proposalTerms(input: CreateProposal, options: Options): ProposalTerms {
  const { baseInstrumentId: base, quoteInstrumentId: quote } = input;
  for (const [field, value] of [
    ['name', input.name],
    ['baseInstrumentId.admin', base.admin],
    ['baseInstrumentId.id', base.id],
    ['quoteInstrumentId.admin', quote.admin],
    ['quoteInstrumentId.id', quote.id],
  ] as const) {
    if (!validIdentifier(value)) throw new InvalidRequest('Invalid pool identifier', field);
  }
  const registered = (instrument: Instrument) => options.instruments.some((item) => sameInstrument(item, instrument));
  if (!registered(base) || !registered(quote))
    throw new CodedFailure(400, 'UNREGISTERED_POOL_INSTRUMENT', 'Both instruments must be registered by the venue');
  if (sameInstrument(base, quote)) throw new InvalidRequest('Instruments must differ', 'quoteInstrumentId');
  const fee = validateField('feeBps', () => decimal(input.feeBps));
  if (fee < 0n || fee >= MAX_FEE_BPS || fee % UNIT !== 0n)
    throw new CodedFailure(400, 'INVALID_POOL_FEE', 'Fee must be whole basis points below 10000');
  return { dvv: options.dvv, baseInstrumentId: base, quoteInstrumentId: quote, feeBps: input.feeBps };
}
