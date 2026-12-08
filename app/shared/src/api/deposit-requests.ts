import { Type, type Static } from '@sinclair/typebox';
import { MAX_DEPOSIT_SLIPPAGE_BPS, verifyDepositLimits } from '../deposit-quote.js';
import { isPreparationExpired } from './party.js';
import { DAML_DECIMAL_PLACES, DECIMAL, POSITIVE_DECIMAL, decimalToUnits } from './amounts.js';
import { createNonBlank, toTimestampMicros, walletSignature, type DisclosedContract } from './helpers.js';
import type { PoolSummary } from './onboarding.js';

const UUID_LENGTH = 36;
const depositRequestId = Type.String({ format: 'uuid', minLength: UUID_LENGTH, maxLength: UUID_LENGTH });
export const DepositRequestPath = Type.Object({
  requestId: depositRequestId,
});
export type DepositRequestPath = Static<typeof DepositRequestPath>;

export const DepositRequestListQuery = Type.Object(
  {
    cursor: Type.Optional(depositRequestId),
    search: Type.Optional(Type.String({ maxLength: 500, pattern: String.raw`^[^\u0000]*$` })),
  },
  { additionalProperties: false },
);
export type DepositRequestListQuery = Static<typeof DepositRequestListQuery>;

const depositAmount = Type.String({ pattern: POSITIVE_DECIMAL.source });
export const DepositRequestInput = Type.Object(
  { poolId: createNonBlank(500), baseAmount: depositAmount, quoteAmount: depositAmount },
  { additionalProperties: false },
);
export type DepositRequestInput = Static<typeof DepositRequestInput>;

export const REQUEST_LIQUIDITY_DEPOSIT_CHOICE = 'PoolAccess_RequestLiquidityDeposit';
export const POOL_TEMPLATES = { pool: 'Pool:Pool', config: 'Pool:PoolConfig', access: 'Pool:PoolAccess' } as const;

export const DepositQuoteInput = Type.Object(
  {
    poolId: DepositRequestInput.properties.poolId,
    side: Type.Union([Type.Literal('base'), Type.Literal('quote')]),
    amount: depositAmount,
    slippageBps: Type.Integer({ minimum: 0, maximum: MAX_DEPOSIT_SLIPPAGE_BPS }),
  },
  { additionalProperties: false },
);
export type DepositQuoteInput = Static<typeof DepositQuoteInput>;

const depositLimits = {
  minLpOut: Type.String({ pattern: DECIMAL.source }),
  minRatio: depositAmount,
  maxRatio: depositAmount,
};
export const DepositQuote = Type.Object(
  {
    input: DepositQuoteInput,
    stateCid: DepositRequestInput.properties.poolId,
    baseAmount: depositAmount,
    quoteAmount: depositAmount,
    expectedLpAmount: depositAmount,
    baseDecimals: Type.Integer({ minimum: 0, maximum: DAML_DECIMAL_PLACES }),
    quoteDecimals: Type.Integer({ minimum: 0, maximum: DAML_DECIMAL_PLACES }),
    ...depositLimits,
    settlementDeadline: Type.String({ format: 'date-time' }),
  },
  { additionalProperties: false },
);
export type DepositQuote = Static<typeof DepositQuote>;

export function isSameDepositQuoteInput(left: DepositQuoteInput, right: DepositQuoteInput): boolean {
  return (
    left.poolId === right.poolId &&
    left.side === right.side &&
    left.slippageBps === right.slippageBps &&
    decimalToUnits(left.amount) === decimalToUnits(right.amount)
  );
}

export function isSameDepositQuote(left: DepositQuote, right: DepositQuote): boolean {
  const amounts = ['baseAmount', 'quoteAmount', 'expectedLpAmount', 'minLpOut', 'minRatio', 'maxRatio'] as const;
  return (
    isSameDepositQuoteInput(left.input, right.input) &&
    left.stateCid === right.stateCid &&
    left.baseDecimals === right.baseDecimals &&
    left.quoteDecimals === right.quoteDecimals &&
    toTimestampMicros(left.settlementDeadline) === toTimestampMicros(right.settlementDeadline) &&
    amounts.every((field) => decimalToUnits(left[field]) === decimalToUnits(right[field]))
  );
}

export const DepositTerms = Type.Object({
  requestId: Type.String(),
  maxBaseAmount: depositAmount,
  maxQuoteAmount: depositAmount,
  ...depositLimits,
  settlementDeadline: Type.String(),
});
export type DepositTerms = Static<typeof DepositTerms>;

export function toDepositTerms(requestId: string, quote: DepositQuote): DepositTerms {
  const { baseAmount: maxBaseAmount, quoteAmount: maxQuoteAmount } = quote;
  const { minLpOut, minRatio, maxRatio, settlementDeadline } = quote;
  return { requestId, maxBaseAmount, maxQuoteAmount, minLpOut, minRatio, maxRatio, settlementDeadline };
}

/** Matches the allocation reference produced by `Lib.Liquidity.depositId`. */
export function toDepositSettlementId(terms: DepositTerms): string {
  const amounts = [terms.maxBaseAmount, terms.maxQuoteAmount, terms.minLpOut, terms.minRatio, terms.maxRatio];
  return ['deposit', terms.requestId, ...amounts.map(decimalToUnits), toTimestampMicros(terms.settlementDeadline)].join(
    ':',
  );
}

export interface DepositWalletCommand {
  partyId: string;
  synchronizerId: string;
  grantContractId: string;
  grantTemplateId: string;
  configCid: string;
  baseHoldingCid: string;
  quoteHoldingCid: string;
  disclosedContracts: DisclosedContract[];
}

/** Both signing paths build the choice from the reviewed terms and the three selected contract IDs. */
export function createDepositExercise(command: DepositWalletCommand, terms: DepositTerms) {
  const { grantTemplateId: templateId, grantContractId: contractId } = command;
  const { configCid, baseHoldingCid, quoteHoldingCid } = command;
  const emptyArgs = { context: { values: {} }, meta: { values: {} } };
  const choiceArgument = {
    configCid,
    terms,
    baseHoldingCid,
    quoteHoldingCid,
    baseAllocationArgs: emptyArgs,
    quoteAllocationArgs: emptyArgs,
    lpAllocationArgs: emptyArgs,
  };
  return { ExerciseCommand: { templateId, contractId, choice: REQUEST_LIQUIDITY_DEPOSIT_CHOICE, choiceArgument } };
}

export const DepositSubmission = Type.Object({ signature: walletSignature }, { additionalProperties: false });
export type DepositSubmission = Static<typeof DepositSubmission>;

export type DepositPreparation = {
  outcome: 'prepared';
  requestId: string;
  quote: DepositQuote;
  command: DepositWalletCommand;
} & ({ wallet: 'cip103' } | { wallet: 'snap'; snap: { preparedTransaction: string; hash: string; expiresAt: string } });

export interface DepositStatus {
  outcome: 'confirmed' | 'pending' | 'expired';
  requestId: string;
}

/** Identifies equivalent deposit terms across retries, including amounts with different trailing zeros. */
export function getDepositTermsKey({ poolId, baseAmount, quoteAmount }: DepositRequestInput): string {
  return JSON.stringify([poolId, String(decimalToUnits(baseAmount)), String(decimalToUnits(quoteAmount))]);
}

export interface DepositRequest extends DepositRequestInput {
  requestId: string;
  traderAccountId: string;
  createdAt: string;
  status: 'unsigned' | Exclude<DepositStatus['outcome'], 'expired'>;
}

export interface DepositRequestPage {
  items: DepositRequest[];
  /** Pass to the next list call with the same search to read older requests. */
  nextCursor: string | null;
  /** Current delegated pools, including their display names and asset symbols. */
  pools: PoolSummary[];
}

/** Verifies the venue's command against the quote the trader actually reviewed, before either wallet signs. */
export function verifyDepositCommand(
  { quote, command }: DepositPreparation,
  reviewed: DepositQuote,
  partyId: string,
): void {
  verifyDepositLimits(reviewed);
  // PoolState is the venue's quoted snapshot. The trader authorizes the explicit terms in the exercise.
  if (
    command.partyId !== partyId ||
    !isSameDepositQuote(quote, reviewed) ||
    isPreparationExpired(reviewed.settlementDeadline)
  )
    throw new Error('The prepared deposit does not match the reviewed quote or has expired.');
  const [packageId = ''] = command.grantTemplateId.split(':');
  if (
    !packageId ||
    command.grantTemplateId !== `${packageId}:${POOL_TEMPLATES.access}` ||
    !command.synchronizerId ||
    !command.baseHoldingCid ||
    !command.quoteHoldingCid ||
    command.baseHoldingCid === command.quoteHoldingCid
  )
    throw new Error('The prepared deposit has invalid inputs.');
  function requireDisclosure(contractId: string, template: string) {
    const templateId = `${packageId}:${template}`;
    const disclosed = command.disclosedContracts.some(
      (contract) =>
        contract.contractId === contractId && contract.templateId === templateId && contract.createdEventBlob,
    );
    if (!contractId || !disclosed) throw new Error(`The prepared deposit has no disclosure for ${template}.`);
  }
  requireDisclosure(reviewed.input.poolId, POOL_TEMPLATES.pool);
  requireDisclosure(command.configCid, POOL_TEMPLATES.config);
  requireDisclosure(command.grantContractId, POOL_TEMPLATES.access);
}
