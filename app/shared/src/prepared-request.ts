/**
 * Checks on a prepared liquidity request. The backend prepares the request choice on the trader's pool access grant
 * and the Snap wallet runs these before it signs, because a signature over an unchecked hash authorizes whatever
 * transaction has that hash.
 */
import type { Value } from '@canton-network/core-ledger-proto';
import { toTimestampMicros } from './api/helpers.js';
import { decimalToUnits, isPositiveDecimal } from './api/amounts.js';
import {
  REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
  toDepositTerms,
  verifyDepositCommand,
  type DepositPreparation,
  type DepositQuote,
} from './api/deposit-requests.js';
import {
  POOL_TEMPLATES,
  type LiquidityRequestKind,
  type LiquidityWalletCommand,
  type SnapPreparation,
} from './api/liquidity-requests.js';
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

/** What the trader reviewed of a request, as the prepared transaction must repeat it. */
interface ReviewedRequest {
  kind: LiquidityRequestKind;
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
) {
  const { root, metadata, inputs, consumedInputs, hash } = await verifyPreparedExercise(snap, partyId, kind);
  const expires = toTimestampMicros(snap.expiresAt);
  verifyPreparedValue(
    metadata.maxRecordTime === expires &&
      expires > BigInt(Date.now()) * 1000n &&
      expires <= toTimestampMicros(settlementDeadline),
    `The prepared ${kind} has expired or its signing window differs from the venue response`,
  );
  const { templateId } = root;
  const template = templateId && [templateId.packageId, templateId.moduleName, templateId.entityName].join(':');
  // Prepared metadata names the physical synchronizer (logical ID followed by protocol version and serial).
  const synchronizerId = metadata.synchronizerId.replace(/::\d+-\d+$/, '');
  verifyPreparedValue(
    metadata.submitterInfo?.commandId === requestId &&
      (metadata.synchronizerId === command.synchronizerId || synchronizerId === command.synchronizerId) &&
      root.choiceId === choice &&
      !root.consuming &&
      !root.interfaceId &&
      root.contractId === command.grantContractId &&
      template === command.grantTemplateId &&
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
  for (const field of ['baseAllocationArgs', 'quoteAllocationArgs', 'lpAllocationArgs'])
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
  return { pool, terms, hash };
}

/** Checks the prepared deposit against the reviewed quote. Returns the hash to sign and the budgets of both tokens. */
export async function verifyPreparedDeposit(preparation: DepositPreparation, reviewed: DepositQuote, partyId: string) {
  verifyDepositCommand(preparation, reviewed, partyId);
  verifyPreparedValue(preparation.wallet === 'snap', 'The venue did not prepare a deposit for the Snap wallet');
  const { pool, terms, hash } = await verifyPreparedLiquidityRequest(
    preparation,
    {
      kind: 'deposit',
      choice: REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
      poolId: reviewed.input.poolId,
      settlementDeadline: reviewed.settlementDeadline,
      // Only the deposit's two holding fields: any other key the venue adds must not widen what may be consumed.
      holdings: {
        baseHoldingCid: preparation.holdings.baseHoldingCid,
        quoteHoldingCid: preparation.holdings.quoteHoldingCid,
      },
    },
    partyId,
  );
  const expected = toDepositTerms(preparation.requestId, reviewed);
  for (const field of ['maxBaseAmount', 'maxQuoteAmount', 'minLpOut', 'minRatio', 'maxRatio'] as const) {
    const amount = getScalar(terms.get(field), 'numeric');
    verifyPreparedValue(
      amount && isPositiveDecimal(amount) && decimalToUnits(amount) === decimalToUnits(expected[field]),
      'The prepared deposit limits differ from the review',
    );
  }
  const amounts = (['base', 'quote'] as const).map((asset) => {
    const token = getRecordFields(pool.get(`${asset}Token`));
    const instrumentId = getScalar(getRecordFields(token.get('instrument')).get('id'), 'text');
    verifyPreparedValue(instrumentId, 'The selected pool does not identify its deposit instruments');
    verifyPreparedValue(
      getScalar(token.get('decimals'), 'int64') === String(reviewed[`${asset}Decimals`]),
      'The selected pool uses a token precision other than the review',
    );
    return { instrumentId, amount: asset === 'base' ? expected.maxBaseAmount : expected.maxQuoteAmount };
  });
  return { hash, amounts };
}
