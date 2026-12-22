import { Type, type Static } from '@sinclair/typebox';
import { decimalToUnits, unitsToDecimal } from './amounts.js';
import type { Balance } from './faucet.js';
import { toTimestampMicros, walletSignature, type DisclosedContract } from './helpers.js';
import type { PoolSummary } from './liquidity.js';
import { isPreparationExpired } from './party.js';

const UUID_LENGTH = 36;
const liquidityRequestId = Type.String({ format: 'uuid', minLength: UUID_LENGTH, maxLength: UUID_LENGTH });

export const LiquidityRequestPath = Type.Object({ requestId: liquidityRequestId });
export type LiquidityRequestPath = Static<typeof LiquidityRequestPath>;

export const LiquidityRequestListQuery = Type.Object(
  {
    cursor: Type.Optional(liquidityRequestId),
    search: Type.Optional(Type.String({ maxLength: 500, pattern: String.raw`^[^\u0000]*$` })),
  },
  { additionalProperties: false },
);
export type LiquidityRequestListQuery = Static<typeof LiquidityRequestListQuery>;

/** What the operator sees of every liquidity request: who asked, in which pool and when. */
export interface LiquidityRequestSummary {
  requestId: string;
  traderAccountId: string;
  partyId: string;
  poolId: string;
  createdAt: string;
}

export interface LiquidityRequestPage<T extends LiquidityRequestSummary> {
  items: T[];
  /** Pass to the next list call with the same search to read older requests. */
  nextCursor: string | null;
  /** Current delegated pools, including their display names and asset symbols. */
  pools: PoolSummary[];
}

/** The trader's signature over the hash of the transaction the venue prepared for the Snap wallet. */
export const LiquidityRequestSubmission = Type.Object({ signature: walletSignature }, { additionalProperties: false });
export type LiquidityRequestSubmission = Static<typeof LiquidityRequestSubmission>;

/** How long a liquidity request stays settleable after the venue quotes it. The trader signs within this window. */
export const LIQUIDITY_SETTLEMENT_WINDOW_MS = 10 * 60_000;

export const POOL_TEMPLATES = {
  pool: 'Pool:Pool',
  config: 'Pool:PoolConfig',
  access: 'Pool:PoolAccess',
  receipt: 'Pool:LiquidityReceipt',
} as const;
export const HOLDING_INTERFACE_ID = '#splice-api-token-holding-v2:Splice.Api.Token.HoldingV2:Holding';
/** The token standard interface of an allocation, and the choices that release it before it settles. */
export const ALLOCATION_INTERFACE_ID = '#splice-api-token-allocation-v2:Splice.Api.Token.AllocationV2:Allocation';
export const ALLOCATION_WITHDRAW_CHOICE = 'Allocation_Withdraw';
export const ALLOCATION_CANCEL_CHOICE = 'Allocation_Cancel';
/** The OpenZeppelin CIP-0112 registry needs no choice context, so every token choice gets empty arguments. */
export const EMPTY_EXTRA_ARGS = { context: { values: {} }, meta: { values: {} } };

/** The owner withdraws an allocation after its deadline: a swap leg or a pool seed that did not settle. */
export function createAllocationWithdrawalExercise(allocationInterfaceId: string, contractId: string, partyId: string) {
  const choiceArgument = { actors: [partyId], extraArgs: EMPTY_EXTRA_ARGS };
  return {
    ExerciseCommand: {
      templateId: allocationInterfaceId,
      contractId,
      choice: ALLOCATION_WITHDRAW_CHOICE,
      choiceArgument,
    },
  };
}

/** The kinds of liquidity request. */
export type LiquidityRequestKind = 'deposit' | 'withdrawal';

/** The terms every request kind signs: the client's request ID and the deadline for settlement. */
export interface LiquidityRequestTerms {
  requestId: string;
  settlementDeadline: string;
}

/** The allocation reference `Lib.Liquidity` gives a request's legs, which starts with the request kind. */
export type SettlementId<K extends LiquidityRequestKind | 'seed' = LiquidityRequestKind> = `${K}:${string}`;

/** The settlement ID of the terms: the request ID, each amount in units of 10^-10 and the deadline in microseconds. */
export function toSettlementId<K extends LiquidityRequestKind | 'seed'>(
  kind: K,
  terms: LiquidityRequestTerms,
  amounts: readonly string[],
): SettlementId<K> {
  const deadline = toTimestampMicros(terms.settlementDeadline);
  return `${kind}:${[terms.requestId, ...amounts.map(decimalToUnits), deadline].join(':')}`;
}

/** The documented reasons, as `CancelReason` in `app/contracts/daml/Lib/Tokens.daml`, that a request did not settle. */
export const CancelReason = Type.Union([
  Type.Literal('Access'),
  Type.Literal('Deadline'),
  Type.Literal('Limit'),
  Type.Literal('Terms'),
]);
export type CancelReason = Static<typeof CancelReason>;

/**
 * How many times the settlement dry run defers one request that the pool would skip. After that the pool settles the
 * request or skips it, and the backend returns its funds. A liquidity request's deferral for `OutOfRange` does not
 * count. A swap's does, and after the last one the backend cancels the swap instead of sending it to the pool.
 */
export const MAX_SETTLEMENT_DEFERRALS = 3;
/** How long the settlement dry run defers a request before it dry-runs the request again. */
export const DEFERRAL_SECONDS = 10;

/**
 * What became of a recorded request: queued until its settlement attempt closes, deferred until `retryAt` because the
 * pool would skip it for `cause` at the current pool state, or abort on an amount outside the Daml `Decimal` range when
 * `cause` is `OutOfRange`, settled with what it moved, or not settled with the reason, the pool's skip reason or
 * rejection as `cause`, and where its funds stand. Funds whose return the backend gave up stay locked until the trader
 * withdraws them after the deadline.
 */
export const LiquidityRequestResult = Type.Union([
  Type.Object({ outcome: Type.Literal('queued') }),
  Type.Object({
    outcome: Type.Literal('deferred'),
    cause: Type.String(),
    deferrals: Type.Integer(),
    retryAt: Type.String(),
  }),
  Type.Object({
    outcome: Type.Literal('settled'),
    baseAmount: Type.String(),
    quoteAmount: Type.String(),
    lpAmount: Type.String(),
    settledAt: Type.String(),
  }),
  Type.Object({
    outcome: Type.Literal('not-settled'),
    reason: CancelReason,
    cause: Type.String(),
    funds: Type.Union([Type.Literal('returning'), Type.Literal('returned'), Type.Literal('locked')]),
  }),
]);
export type LiquidityRequestResult = Static<typeof LiquidityRequestResult>;

/**
 * Where a prepared liquidity request stands: locked by Canton with its result, still open, or past the time it could
 * commit.
 */
export const LiquidityRequestStatus = Type.Union([
  Type.Object({ outcome: Type.Literal('confirmed'), requestId: Type.String(), result: LiquidityRequestResult }),
  Type.Object({ outcome: Type.Union([Type.Literal('pending'), Type.Literal('expired')]), requestId: Type.String() }),
]);
export type LiquidityRequestStatus = Static<typeof LiquidityRequestStatus>;

/** Whether Canton recorded a listed request and, once it did, its result. */
export type LiquidityRequestState = { status: 'pending' } | { status: 'confirmed'; result: LiquidityRequestResult };

export interface PoolInstrument {
  admin: string;
  id: string;
}

/** What both wallets need to exercise a request choice on the trader's pool access grant. */
export interface LiquidityWalletCommand {
  partyId: string;
  synchronizerId: string;
  grantContractId: string;
  grantTemplateId: string;
  configCid: string;
  disclosedContracts: DisclosedContract[];
}

/** The transaction the venue prepared for the Snap wallet, signable until `expiresAt`. */
export interface SnapPreparation {
  preparedTransaction: string;
  hash: string;
  expiresAt: string;
}

/**
 * A prepared liquidity request: the command for a CIP-0103 wallet, which selects its own holdings from `Cip103`'s
 * instruments, or the transaction the Snap wallet signs with the holdings the venue selected.
 */
export type LiquidityPreparation<Q, Cip103 extends object, Holdings extends object> = {
  outcome: 'prepared';
  requestId: string;
  quote: Q;
  command: LiquidityWalletCommand;
} & (({ wallet: 'cip103' } & Cip103) | { wallet: 'snap'; holdings: Holdings; snap: SnapPreparation });

/** A holding of the token standard, as a request input. */
export interface HoldingCandidate {
  contractId: string;
  account: { owner: string | null; provider: string | null; id: string };
  instrumentId: PoolInstrument;
  amount: string;
  locked: boolean;
}

const isBasicAccount = (account: HoldingCandidate['account']) => account.provider === null && account.id === '';

/** Totals include all the owner's accounts. A request can spend only one holding in the basic account. */
export function sumHoldings(holdings: readonly Omit<HoldingCandidate, 'contractId'>[], owner: string): Balance[] {
  const totals = new Map<
    string,
    { admin: string; instrumentId: string; available: bigint; locked: bigint; largestUnlocked: bigint }
  >();
  for (const { account, instrumentId, amount, locked } of holdings) {
    if (account.owner !== owner) continue;
    const key = JSON.stringify([instrumentId.admin, instrumentId.id]);
    const total = totals.get(key) ?? {
      admin: instrumentId.admin,
      instrumentId: instrumentId.id,
      available: 0n,
      locked: 0n,
      largestUnlocked: 0n,
    };
    const units = decimalToUnits(amount);
    total[locked ? 'locked' : 'available'] += units;
    if (!locked && isBasicAccount(account) && units > total.largestUnlocked) total.largestUnlocked = units;
    totals.set(key, total);
  }
  return [...totals.values()].map((total) => ({
    ...total,
    available: unitsToDecimal(total.available),
    locked: unitsToDecimal(total.locked),
    largestUnlocked: unitsToDecimal(total.largestUnlocked),
  }));
}

/** The first unlocked holding of the instrument in the trader's basic account that covers the amount alone. */
export function findHolding(
  candidates: readonly HoldingCandidate[],
  partyId: string,
  instrument: PoolInstrument,
  amount: string,
): string | undefined {
  return candidates.find(
    ({ account, instrumentId, locked, ...holding }) =>
      account.owner === partyId &&
      isBasicAccount(account) &&
      instrumentId.admin === instrument.admin &&
      instrumentId.id === instrument.id &&
      !locked &&
      decimalToUnits(holding.amount) >= decimalToUnits(amount),
  )?.contractId;
}

/**
 * The request choice on the grant, with the reviewed terms, the configuration and the selected holdings. The
 * OpenZeppelin CIP-0112 registry needs no choice context, so every allocation gets empty arguments.
 */
export function createLiquidityExercise(
  command: LiquidityWalletCommand,
  choice: string,
  terms: LiquidityRequestTerms,
  holdings: Record<`${string}HoldingCid`, string>,
) {
  const { grantTemplateId: templateId, grantContractId: contractId, configCid } = command;
  const choiceArgument = {
    ...holdings,
    configCid,
    terms,
    baseAllocationArgs: EMPTY_EXTRA_ARGS,
    quoteAllocationArgs: EMPTY_EXTRA_ARGS,
    lpAllocationArgs: EMPTY_EXTRA_ARGS,
  };
  return { ExerciseCommand: { templateId, contractId, choice, choiceArgument } };
}

export type LiquidityExercise = ReturnType<typeof createLiquidityExercise>;

/**
 * Verifies the venue's command before either wallet signs: the kind's check that it prepared the reviewed quote, the
 * trader's party, a deadline still ahead, a grant of the pool package and the pool, configuration and grant disclosed.
 */
export function verifyLiquidityCommand(
  command: LiquidityWalletCommand,
  {
    isReviewedQuote,
    partyId,
    poolId,
    settlementDeadline,
  }: { isReviewedQuote: boolean; partyId: string; poolId: string; settlementDeadline: string },
  nowMs = Date.now(),
): void {
  if (!isReviewedQuote || command.partyId !== partyId || isPreparationExpired(settlementDeadline, nowMs))
    throw new Error('The prepared request does not match the reviewed quote or has expired.');
  const [packageId = ''] = command.grantTemplateId.split(':');
  if (!packageId || command.grantTemplateId !== `${packageId}:${POOL_TEMPLATES.access}` || !command.synchronizerId)
    throw new Error('The prepared request has invalid inputs.');
  function requireDisclosure(contractId: string, template: string) {
    const templateId = `${packageId}:${template}`;
    const disclosed = command.disclosedContracts.some(
      (contract) =>
        contract.contractId === contractId && contract.templateId === templateId && contract.createdEventBlob,
    );
    if (!contractId || !disclosed) throw new Error(`The prepared request has no disclosure for ${template}.`);
  }
  requireDisclosure(poolId, POOL_TEMPLATES.pool);
  requireDisclosure(command.configCid, POOL_TEMPLATES.config);
  requireDisclosure(command.grantContractId, POOL_TEMPLATES.access);
}
