/**
 * Checks on a prepared liquidity request. The backend prepares the request choice on the trader's pool access grant
 * and the Snap wallet runs these before it signs, because a signature over an unchecked hash authorizes whatever
 * transaction has that hash.
 */
import type { Identifier, Value } from '@canton-network/core-ledger-proto';
import { toTimestampMicros } from './api/helpers.js';
import { DECIMAL, isPositiveDecimal, isSameAmount, type TokenAmount } from './api/amounts.js';
import {
  REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
  toDepositTerms,
  verifyDepositCommand,
  type DepositPreparation,
  type DepositQuote,
} from './api/deposit-requests.js';
import {
  REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE,
  toWithdrawalTerms,
  verifyWithdrawalCommand,
  type WithdrawalPreparation,
  type WithdrawalQuote,
} from './api/withdrawals.js';
import {
  ALLOCATION_INTERFACE_ID,
  ALLOCATION_WITHDRAW_CHOICE,
  POOL_TEMPLATES,
  verifyLiquidityCommand,
  type LiquidityPreparation,
  type LiquidityRequestKind,
  type LiquidityWalletCommand,
  type SnapPreparation,
} from './api/liquidity-requests.js';
import * as swaps from './api/swaps.js';
import type { TokenPrecisions } from './api/liquidity.js';
import {
  verifyPreparedValue,
  getRecordFields,
  getScalar,
  isOnlyParty,
  verifyPreparedExercise,
} from './prepared-claim.js';

function isEmptyAllocationArgs(value: Value | undefined): boolean {
  const fields = getRecordFields(value);
  return (
    fields.size === 2 &&
    ['context', 'meta'].every((field) => {
      const wrapper = getRecordFields(fields.get(field));
      const values = wrapper.get('values')?.sum;
      return wrapper.size === 1 && values?.oneofKind === 'textMap' && values.textMap.entries.length === 0;
    })
  );
}

/** Prepared metadata names the physical synchronizer (logical ID followed by protocol version and serial). */
const isPreparedSynchronizer = (physicalId: string, logicalId: string) =>
  physicalId === logicalId || physicalId.replace(/::\d+-\d+$/, '') === logicalId;

const toQualifiedId = (id: Identifier | undefined) => id && `${id.packageId}:${id.moduleName}:${id.entityName}`;

/** What the trader reviewed of a request, as the prepared transaction must repeat it. */
interface ReviewedRequest {
  kind: LiquidityRequestKind | 'swap';
  choice: string;
  poolId: string;
  settlementDeadline: string;
  /** The choice's holding arguments: the only contracts the request may consume. */
  holdings: Record<string, string>;
}

/**
 * Checks what every request kind shares: the root is the trader's nonconsuming request choice on their grant of the
 * reviewed pool, signable until the venue's expiry and no later than the deadline, with the reviewed configuration,
 * holdings, request ID and deadline and empty allocation arguments, consuming only the holdings. Returns the pool's
 * and the terms' fields for the kind's own checks, and the hash to sign.
 */
async function verifyPreparedLiquidityRequest(
  { requestId, command, snap }: { requestId: string; command: LiquidityWalletCommand; snap: SnapPreparation },
  { kind, choice, poolId, settlementDeadline, holdings }: ReviewedRequest,
  partyId: string,
  getTimeMs = Date.now,
) {
  const { root, metadata, inputs, consumedInputs, hash } = await verifyPreparedExercise(snap, partyId, kind);
  const expires = toTimestampMicros(snap.expiresAt);
  verifyPreparedValue(
    metadata.maxRecordTime === expires &&
      expires > BigInt(getTimeMs()) * 1000n &&
      expires <= toTimestampMicros(settlementDeadline),
    `The prepared ${kind} has expired or its signing window differs from the venue response`,
  );
  const { templateId } = root;
  verifyPreparedValue(
    metadata.submitterInfo?.commandId === requestId &&
      isPreparedSynchronizer(metadata.synchronizerId, command.synchronizerId) &&
      root.choiceId === choice &&
      !root.consuming &&
      !root.interfaceId &&
      root.contractId === command.grantContractId &&
      toQualifiedId(templateId) === command.grantTemplateId &&
      isOnlyParty(root.actingParties, partyId),
    `The transaction does not request this ${kind} as the trader`,
  );

  // The reviewed pool CID anchors the package of the config and grant used by this exercise.
  function requirePoolInput(contractId: string, templateName: string) {
    const input = inputs.find((contract) => contract.contractId === contractId);
    verifyPreparedValue(
      input?.templateId?.packageId === templateId?.packageId &&
        input?.templateId &&
        `${input.templateId.moduleName}:${input.templateId.entityName}` === templateName,
      `The ${kind} inputs do not belong to the selected pool package`,
    );
    return getRecordFields(input.argument);
  }
  const pool = requirePoolInput(poolId, POOL_TEMPLATES.pool);
  const access = requirePoolInput(root.contractId, POOL_TEMPLATES.access);
  const config = requirePoolInput(command.configCid, POOL_TEMPLATES.config);
  const dvv = getScalar(pool.get('dvv'), 'party');
  verifyPreparedValue(
    dvv &&
      getScalar(config.get('dvv'), 'party') === dvv &&
      getScalar(access.get('dvv'), 'party') === dvv &&
      getScalar(config.get('poolCid'), 'contractId') === poolId &&
      getScalar(access.get('trader'), 'party') === partyId &&
      getScalar(access.get('poolCid'), 'contractId') === poolId,
    `The ${kind} grant or configuration belongs to another party or pool`,
  );
  const args = getRecordFields(root.chosenValue);
  for (const [field, contractId] of Object.entries({ ...holdings, configCid: command.configCid }))
    verifyPreparedValue(
      getScalar(args.get(field), 'contractId') === contractId,
      `The ${kind} uses another holding or configuration`,
    );
  const allocations = kind === 'swap' ? ['input', 'output'] : ['base', 'quote', 'lp'];
  for (const field of allocations.map((name) => `${name}AllocationArgs`))
    verifyPreparedValue(isEmptyAllocationArgs(args.get(field)), `The ${kind} contains unreviewed allocation arguments`);

  const terms = getRecordFields(args.get('terms'));
  verifyPreparedValue(
    getScalar(terms.get('requestId'), 'text') === requestId &&
      getScalar(terms.get('settlementDeadline'), 'timestamp') === String(toTimestampMicros(settlementDeadline)),
    'The prepared request ID or deadline differs from the review',
  );
  verifyPreparedValue(
    consumedInputs.every(({ contractId }) => Object.values(holdings).includes(contractId)),
    `The ${kind} consumes a contract other than its input holdings`,
  );
  if (kind === 'swap')
    verifyPreparedValue(consumedInputs.length === 1, 'The prepared swap must consume its input holding');
  return { pool, terms, hash };
}

type PoolToken = 'base' | 'quote' | 'lp';

/** The instrument ID of each of the pool's `tokens`. A base or quote token must have the reviewed precision. */
function requirePoolInstruments<T extends PoolToken>(
  pool: Map<string, Value>,
  tokens: readonly T[],
  decimals?: TokenPrecisions,
): Record<T, string> {
  const entries = tokens.map((token: PoolToken) => {
    const fields = getRecordFields(pool.get(`${token}Token`));
    const instrumentId = getScalar(getRecordFields(fields.get('instrument')).get('id'), 'text');
    verifyPreparedValue(instrumentId, `The selected pool does not identify its ${token} instrument`);
    verifyPreparedValue(
      !decimals ||
        token === 'lp' ||
        getScalar(fields.get('decimals'), 'int64') === String(decimals[`${token}Decimals`]),
      'The selected pool uses a token precision other than the review',
    );
    return [token, instrumentId] as const;
  });
  return Object.fromEntries(entries) as Record<T, string>;
}

/** Checks that the prepared terms repeat the reviewed amounts in `fields`. */
function verifyPreparedAmounts<T extends Record<keyof T, string>>(
  kind: ReviewedRequest['kind'],
  terms: Map<string, Value>,
  expected: T,
  fields: readonly (keyof T & string)[],
) {
  for (const field of fields) {
    const amount = getScalar(terms.get(field), 'numeric');
    verifyPreparedValue(
      amount !== undefined && DECIMAL.test(amount) && isSameAmount(amount, expected[field]),
      `The prepared ${kind} limits differ from the review`,
    );
  }
}

/**
 * Checks a deposit or withdrawal that the venue prepared for the Snap wallet: what every request kind shares, the
 * reviewed `limits` in the terms and the precision of each of the pool's `tokens`. Only the kind's `holdingFields` may
 * be consumed: any other holding the venue adds must not widen what may be consumed. Returns the hash to sign and the
 * instrument ID of each token.
 */
async function verifyPreparedLiquidityQuote<F extends string, T extends Record<keyof T, string>, K extends PoolToken>(
  preparation: LiquidityPreparation<unknown, object, Record<F, string>>,
  reviewed: TokenPrecisions & { input: { poolId: string }; settlementDeadline: string },
  partyId: string,
  check: {
    kind: LiquidityRequestKind;
    choice: string;
    holdingFields: readonly F[];
    expected: T;
    limits: readonly (keyof T & string)[];
    tokens: readonly K[];
  },
) {
  const { kind, holdingFields } = check;
  verifyPreparedValue(preparation.wallet === 'snap', `The venue did not prepare a ${kind} for the Snap wallet`);
  const { poolId } = reviewed.input;
  const holdings = Object.fromEntries(holdingFields.map((field) => [field, preparation.holdings[field]]));
  const request = { kind, choice: check.choice, poolId, settlementDeadline: reviewed.settlementDeadline, holdings };
  const { pool, terms, hash } = await verifyPreparedLiquidityRequest(preparation, request, partyId);
  verifyPreparedAmounts(kind, terms, check.expected, check.limits);
  return { hash, instruments: requirePoolInstruments(pool, check.tokens, reviewed) };
}

/** Checks the prepared deposit against the reviewed quote. Returns the hash to sign and the budgets of both tokens. */
export async function verifyPreparedDeposit(preparation: DepositPreparation, reviewed: DepositQuote, partyId: string) {
  verifyDepositCommand(preparation, reviewed, partyId);
  const expected = toDepositTerms(preparation.requestId, reviewed);
  const { hash, instruments } = await verifyPreparedLiquidityQuote(preparation, reviewed, partyId, {
    kind: 'deposit',
    choice: REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
    holdingFields: ['baseHoldingCid', 'quoteHoldingCid'],
    expected,
    limits: ['maxBaseAmount', 'maxQuoteAmount', 'minLpOut', 'minRatio', 'maxRatio'],
    tokens: ['base', 'quote'],
  });
  const amounts = [
    { instrumentId: instruments.base, amount: expected.maxBaseAmount },
    { instrumentId: instruments.quote, amount: expected.maxQuoteAmount },
  ];
  return { hash, amounts };
}

/**
 * Checks the prepared withdrawal against the reviewed quote: the LP amount, both minima and the token precision.
 * Returns the hash to sign, the LP amount the withdrawal locks for burning and the least of each payout token.
 */
export async function verifyPreparedWithdrawal(
  preparation: WithdrawalPreparation,
  reviewed: WithdrawalQuote,
  partyId: string,
) {
  verifyWithdrawalCommand(preparation, reviewed, partyId);
  const expected = toWithdrawalTerms(preparation.requestId, reviewed);
  const { hash, instruments } = await verifyPreparedLiquidityQuote(preparation, reviewed, partyId, {
    kind: 'withdrawal',
    choice: REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE,
    holdingFields: ['lpHoldingCid'],
    expected,
    limits: ['lpAmount', 'minBaseOut', 'minQuoteOut'],
    tokens: ['base', 'quote', 'lp'],
  });
  return {
    hash,
    amounts: [{ instrumentId: instruments.lp, amount: expected.lpAmount }],
    minimums: [
      { instrumentId: instruments.base, amount: expected.minBaseOut },
      { instrumentId: instruments.quote, amount: expected.minQuoteOut },
    ],
  };
}

/** Checks the prepared swap against the reviewed terms on the venue's clock. Returns the hash, payment and minimum. */
export async function verifyPreparedSwap(
  preparation: swaps.SnapSwapPreparation,
  reviewed: swaps.SwapSnapPrepare,
  partyId: string,
  getVenueTimeMs = Date.now,
) {
  const { poolId, grantCid, terms: expected } = reviewed;
  const { direction, amountIn, minOut, settlementDeadline } = expected;
  const isReviewedQuote =
    preparation.poolId === poolId &&
    preparation.command.grantContractId === grantCid &&
    preparation.requestId === expected.requestId &&
    swaps.toSwapSettlementId(preparation.terms) === swaps.toSwapSettlementId(expected);
  const command = { isReviewedQuote, partyId, poolId, settlementDeadline };
  verifyLiquidityCommand(preparation.command, command, getVenueTimeMs());
  const holdings = { inputHoldingCid: preparation.inputHoldingCid };
  const request = { kind: 'swap', choice: swaps.REQUEST_SWAP_CHOICE, poolId, settlementDeadline, holdings } as const;
  const { pool, terms, hash } = await verifyPreparedLiquidityRequest(preparation, request, partyId, getVenueTimeMs);
  const signed = terms.get('direction')?.sum;
  verifyPreparedValue(
    signed?.oneofKind === 'enum' && signed.enum.constructor === direction,
    'The prepared swap direction differs from the review',
  );
  verifyPreparedAmounts('swap', terms, expected, ['amountIn', 'minOut']);
  const inRange = swaps.isSwapDeadlineInRange(settlementDeadline, preparation, getVenueTimeMs());
  verifyPreparedValue(inRange, swaps.swapDeadlineMessage);
  const { base, quote } = requirePoolInstruments(pool, ['base', 'quote']);
  const [input, output] = direction === 'BaseToQuote' ? [base, quote] : [quote, base];
  return {
    hash,
    amounts: [{ instrumentId: input, amount: amountIn }],
    minimums: [{ instrumentId: output, amount: minOut }],
  };
}

const getOptional = (value: Value | undefined) =>
  value?.sum.oneofKind === 'optional' ? value.sum.optional.value : undefined;

/** Checks a prepared withdrawal of one allocation of the listed swap. Returns the hash and the input it returns. */
export async function verifyPreparedSwapRecovery(
  preparation: swaps.SwapRecoveryPreparation,
  reviewed: swaps.SwapRequest,
  leg: swaps.SwapRecovery['leg'],
  partyId: string,
): Promise<{ hash: Uint8Array<ArrayBuffer>; amounts: TokenAmount[] }> {
  const getVenueTimeMs = swaps.createVenueClock(preparation.reportedAtMs);
  const contractId = swaps.verifySwapRecovery(preparation, reviewed, leg, partyId, getVenueTimeMs());
  const { snap, commandId, synchronizerId, allocationInterfaceId, disclosedContract } = preparation;
  const { root, metadata, inputs, consumedInputs, hash } = await verifyPreparedExercise(snap, partyId, 'swap recovery');
  const expires = toTimestampMicros(snap.expiresAt);
  verifyPreparedValue(
    metadata.maxRecordTime === expires && expires > BigInt(getVenueTimeMs()) * 1000n,
    'The swap recovery signing window has expired or differs from the venue response',
  );
  const args = getRecordFields(root.chosenValue);
  const actors = args.get('actors')?.sum;
  const allocation = inputs.find((input) => input.contractId === contractId);
  const { interfaceId } = root;
  verifyPreparedValue(
    commandId === (await swaps.toSwapRecoveryCommandId(contractId)) &&
      metadata.submitterInfo?.commandId === commandId &&
      isPreparedSynchronizer(metadata.synchronizerId, synchronizerId) &&
      root.contractId === contractId &&
      root.choiceId === ALLOCATION_WITHDRAW_CHOICE &&
      !root.consuming &&
      interfaceId &&
      ALLOCATION_INTERFACE_ID.endsWith(`:${interfaceId.moduleName}:${interfaceId.entityName}`) &&
      toQualifiedId(interfaceId) === allocationInterfaceId &&
      toQualifiedId(root.templateId) === disclosedContract.templateId &&
      toQualifiedId(allocation?.templateId) === disclosedContract.templateId &&
      allocation &&
      isOnlyParty(root.actingParties, partyId) &&
      actors?.oneofKind === 'list' &&
      isOnlyParty(
        actors.list.elements.map((actor) => getScalar(actor, 'party') ?? ''),
        partyId,
      ) &&
      args.size === 2 &&
      isEmptyAllocationArgs(args.get('extraArgs')),
    'The transaction does not withdraw the selected allocation as this trader',
  );

  const state = getRecordFields(getRecordFields(allocation.argument).get('state'));
  const settlement = getRecordFields(state.get('settlement'));
  const spec = getRecordFields(state.get('allocation'));
  const committed = spec.get('committed')?.sum;
  verifyPreparedValue(
    getScalar(settlement.get('id'), 'text') === reviewed.swapId &&
      getScalar(getOptional(settlement.get('cid')), 'contractId') === reviewed.poolId &&
      getScalar(getOptional(getRecordFields(spec.get('authorizer')).get('owner')), 'party') === partyId &&
      committed?.oneofKind === 'bool' &&
      committed.bool &&
      getScalar(getOptional(spec.get('settlementDeadline')), 'timestamp') ===
        String(toTimestampMicros(reviewed.terms.settlementDeadline)),
    'The registry allocation does not match the reviewed swap',
  );
  const sender = leg === 'input';
  const sides = spec.get('transferLegSides')?.sum;
  const locked = state.get('lockedHoldingCids')?.sum;
  verifyPreparedValue(
    sides?.oneofKind === 'list' &&
      sides.list.elements.length === (sender ? 1 : 0) &&
      locked?.oneofKind === 'list' &&
      Boolean(locked.list.elements.length) === sender,
    'The allocation does not match the selected input or receipt',
  );

  // Allocation_Withdraw archives the allocation and unlocks each of its holdings in child exercises.
  const expected = new Set([contractId]);
  for (const holding of locked.list.elements) {
    const cid = getScalar(holding, 'contractId');
    verifyPreparedValue(cid && !expected.has(cid), 'The allocation lists an invalid locked holding');
    expected.add(cid);
  }
  verifyPreparedValue(
    consumedInputs.every(({ contractId: cid, choiceId }) => choiceId === 'Archive' && expected.delete(cid)) &&
      expected.size === 0,
    'The recovery must archive only the allocation and its locked holdings',
  );
  if (!sender) return { hash, amounts: [] };

  const fixedLeg = getRecordFields(sides.list.elements[0]);
  const side = fixedLeg.get('side')?.sum;
  const amount = getScalar(fixedLeg.get('amount'), 'numeric');
  const instrumentId = getScalar(fixedLeg.get('instrumentId'), 'text');
  verifyPreparedValue(
    side?.oneofKind === 'enum' &&
      side.enum.constructor === swaps.ALLOCATION_SENDER_SIDE &&
      getScalar(fixedLeg.get('transferLegId'), 'text') === 'input-swap' &&
      instrumentId &&
      amount &&
      isPositiveDecimal(amount) &&
      isSameAmount(amount, reviewed.terms.amountIn),
    'The input allocation does not carry the reviewed swap amount',
  );
  return { hash, amounts: [{ instrumentId, amount: reviewed.terms.amountIn }] };
}
