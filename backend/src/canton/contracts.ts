/**
 * The JSON encoding of the Daml records that the adapter reads and writes. Values use the JSON
 * Ledger API encoding: parties, contract ids and text as strings, Numeric and Int64 as strings,
 * Optional as null or the value, and records as objects with field names.
 */
import type { Instrument } from '../tokens/model.js';
import { numericText, numericUnits } from '../platform/decimal.js';
import { array, boolean, integer, object, record, string, strings } from './decode.js';

/** The shared settlement choices and their Daml JSON variant tags. */
export const POOL_SETTLE = 'Pool_Settle';
export const VENUE_SETTLE = 'VenueDelegation_Settle';
export const SETTLEMENT_BATCH_TAG = {
  swap: 'SettlementBatch_Swap',
  deposit: 'SettlementBatch_Deposit',
  withdrawal: 'SettlementBatch_Withdrawal',
} as const;
export const SETTLEMENT_RESULT_TAG = {
  swap: 'SettlementResult_Swap',
  deposit: 'SettlementResult_Deposit',
  withdrawal: 'SettlementResult_Withdrawal',
} as const;

export type DamlAccount = ReturnType<typeof account>;

export type Token = ReturnType<typeof token>;

export type PoolContract = ReturnType<typeof pool>;

export type PoolConfigContract = ReturnType<typeof poolConfig>;

export type PoolStateContract = ReturnType<typeof poolState>;

export type PoolSettings = ReturnType<typeof poolSettings>;

export type PoolProposalContract = ReturnType<typeof poolProposal>;

export type PoolFactoryContract = ReturnType<typeof poolFactory>;

export type VenueDelegationContract = ReturnType<typeof venueDelegation>;

/** The standard `HoldingV2` view; `locked` is whether the holding carries a lock. */
export interface HoldingView {
  readonly account: DamlAccount;
  readonly instrumentId: Instrument;
  readonly amount: string;
  readonly locked: boolean;
}

export interface TestTokenAmount {
  readonly instrumentId: string;
  readonly amount: string;
}

export type Attestation = ReturnType<typeof attestation>;

export type Access = ReturnType<typeof access>;

/** A Numeric 10 value in the plain scale-10 text of the API, whatever form the participant wrote. */
export function numeric(value: unknown, what: string): string {
  return numericText(numericUnits(string(value, what)));
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** A Daml Int64, exact over its full range. */
export function int64(value: unknown, what: string): bigint {
  // The participant writes Int64 as a string; `parseLedgerJson` makes a large number a bigint.
  const exact = typeof value === 'number' ? integer(value, what) : value;
  const source = typeof exact === 'number' || typeof exact === 'bigint' ? String(exact) : string(exact, what);
  const parsed = /^-?\d+$/.test(source) ? BigInt(source) : undefined;
  if (parsed === undefined || parsed < INT64_MIN || parsed > INT64_MAX) {
    throw new Error(`Unexpected participant response: ${what} is not an Int64`);
  }
  return parsed;
}

function optionalText(value: unknown, what: string): string | null {
  return value === null || value === undefined ? null : string(value, what);
}

export const instrument = object('instrument', {
  admin: string,
  id: string,
});

export const account = object('account', {
  owner: optionalText,
  provider: optionalText,
  id: string,
});

export const token = object('token', {
  instrument: instrument,
  allocationFactory: string,
  settlementFactory: string,
  decimals: int64,
});

export function encodeToken(value: Token): Record<string, unknown> {
  return { ...value, decimals: String(value.decimals) };
}

export const pool = object('Pool', {
  dvv: string,
  baseToken: token,
  quoteToken: token,
  lpToken: token,
  baseAccount: account,
  quoteAccount: account,
});

export const poolConfig = object('PoolConfig', {
  poolCid: string,
  dvv: string,
  venueOperator: string,
  feeBps: numeric,
  initialRatio: numeric,
});

export const poolState = object('PoolState', {
  poolCid: string,
  dvv: string,
  baseReserve: numeric,
  quoteReserve: numeric,
  lpTokenSupply: numeric,
  baseHoldingCids: strings,
  quoteHoldingCids: strings,
});

export const poolSettings = object('PoolSettings', {
  dvv: string,
  poolId: string,
  baseToken: token,
  quoteToken: token,
  lpAllocationFactory: string,
  lpSettlementFactory: string,
  feeBps: numeric,
});

export function encodePoolSettings(value: PoolSettings): Record<string, unknown> {
  return { ...value, baseToken: encodeToken(value.baseToken), quoteToken: encodeToken(value.quoteToken) };
}

export const poolProposal = object('PoolProposal', {
  factoryCid: string,
  venueOperator: string,
  settings: (value) => poolSettings(value),
  accepted: boolean,
});

export const poolFactory = object('PoolFactory', {
  dvv: string,
  venueOperator: string,
});

export const venueDelegation = object('VenueDelegation', {
  dvv: string,
  venueOperator: string,
  poolCid: string,
});

export function holdingView(value: unknown): HoldingView {
  const fields = record(value, 'HoldingView');
  return {
    account: account(fields.account, 'HoldingView.account'),
    instrumentId: instrument(fields.instrumentId, 'HoldingView.instrumentId'),
    amount: numeric(fields.amount, 'HoldingView.amount'),
    locked: fields.lock !== null && fields.lock !== undefined,
  };
}

export function testTokenAmounts(value: unknown, what: string): TestTokenAmount[] {
  return array(value, what, (item, itemWhat) => {
    const fields = record(item, itemWhat);
    return {
      instrumentId: string(fields.instrumentId, `${itemWhat}.instrumentId`),
      amount: numeric(fields.amount, `${itemWhat}.amount`),
    };
  });
}

export const attestation = object('KycAttestation', {
  venueOperator: string,
  trader: string,
  pools: strings,
});

export const access = object('PoolAccess', {
  venueOperator: string,
  trader: string,
  poolCid: string,
  attestationCid: string,
});

export function sameAttestation(left: Attestation, right: Attestation): boolean {
  return (
    left.venueOperator === right.venueOperator &&
    left.trader === right.trader &&
    left.pools.length === right.pools.length &&
    left.pools.every((poolId, index) => poolId === right.pools[index])
  );
}

export function sameAccess(left: Access, right: Access): boolean {
  return (
    left.venueOperator === right.venueOperator &&
    left.trader === right.trader &&
    left.poolCid === right.poolCid &&
    left.attestationCid === right.attestationCid
  );
}

export function sameAccount(left: DamlAccount, right: DamlAccount): boolean {
  return left.owner === right.owner && left.provider === right.provider && left.id === right.id;
}
