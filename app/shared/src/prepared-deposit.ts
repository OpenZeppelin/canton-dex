import type { Value } from '@canton-network/core-ledger-proto';
import { toTimestampMicros } from './api/helpers.js';
import { decimalToUnits, isPositiveDecimal } from './api/amounts.js';
import {
  REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
  POOL_TEMPLATES,
  toDepositTerms,
  verifyDepositCommand,
  type DepositPreparation,
  type DepositQuote,
} from './api/deposit-requests.js';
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

/** Checks the actual prepared exercise and its grant before the Snap signs the request. */
export async function verifyPreparedDeposit(preparation: DepositPreparation, reviewed: DepositQuote, partyId: string) {
  verifyDepositCommand(preparation, reviewed, partyId);
  verifyPreparedValue(preparation.wallet === 'snap', 'The venue did not prepare a deposit for the Snap wallet');
  const { snap, command, requestId } = preparation;
  const { root, metadata, inputs, consumedInputs, hash } = await verifyPreparedExercise(snap, partyId, 'deposit');
  const expires = toTimestampMicros(snap.expiresAt);
  verifyPreparedValue(
    metadata.maxRecordTime === expires &&
      expires > BigInt(Date.now()) * 1000n &&
      expires <= toTimestampMicros(reviewed.settlementDeadline),
    'The prepared deposit has expired or its signing window differs from the venue response',
  );
  const { templateId } = root;
  const template = templateId && [templateId.packageId, templateId.moduleName, templateId.entityName].join(':');
  // Prepared metadata names the physical synchronizer (logical ID followed by protocol version and serial).
  const synchronizerId = metadata.synchronizerId.replace(/::\d+-\d+$/, '');
  verifyPreparedValue(
    metadata.submitterInfo?.commandId === requestId &&
      (metadata.synchronizerId === command.synchronizerId || synchronizerId === command.synchronizerId) &&
      root.choiceId === REQUEST_LIQUIDITY_DEPOSIT_CHOICE &&
      !root.consuming &&
      !root.interfaceId &&
      root.contractId === command.grantContractId &&
      template === command.grantTemplateId &&
      isOnlyParty(root.actingParties, partyId),
    'The transaction does not request this deposit as the trader',
  );

  // The reviewed pool CID anchors the package of the config and grant used by this exercise.
  function requirePoolInput(contractId: string, templateName: string) {
    const input = inputs.find((contract) => contract.contractId === contractId);
    verifyPreparedValue(
      input?.templateId?.packageId === templateId?.packageId &&
        input?.templateId &&
        `${input.templateId.moduleName}:${input.templateId.entityName}` === templateName,
      'The deposit inputs do not belong to the selected pool package',
    );
    return getRecordFields(input.argument);
  }
  const pool = requirePoolInput(reviewed.input.poolId, POOL_TEMPLATES.pool);
  const access = requirePoolInput(root.contractId, POOL_TEMPLATES.access);
  const config = requirePoolInput(command.configCid, POOL_TEMPLATES.config);
  const dvv = getScalar(pool.get('dvv'), 'party');
  verifyPreparedValue(
    dvv &&
      getScalar(config.get('dvv'), 'party') === dvv &&
      getScalar(access.get('dvv'), 'party') === dvv &&
      getScalar(config.get('poolCid'), 'contractId') === reviewed.input.poolId &&
      getScalar(access.get('trader'), 'party') === partyId &&
      getScalar(access.get('poolCid'), 'contractId') === reviewed.input.poolId,
    'The deposit grant or configuration belongs to another party or pool',
  );
  const args = getRecordFields(root.chosenValue);
  const selected = { ...preparation.holdings, configCid: command.configCid };
  for (const [field, contractId] of Object.entries(selected))
    verifyPreparedValue(
      getScalar(args.get(field), 'contractId') === contractId,
      'The deposit uses another holding or configuration',
    );
  for (const field of ['baseAllocationArgs', 'quoteAllocationArgs', 'lpAllocationArgs'])
    verifyPreparedValue(isEmptyAllocationArgs(args.get(field)), 'The deposit contains unreviewed allocation arguments');

  const terms = getRecordFields(args.get('terms'));
  const expected = toDepositTerms(requestId, reviewed);
  verifyPreparedValue(
    getScalar(terms.get('requestId'), 'text') === requestId &&
      getScalar(terms.get('settlementDeadline'), 'timestamp') ===
        String(toTimestampMicros(expected.settlementDeadline)),
    'The prepared request ID or deadline differs from the review',
  );
  for (const field of ['maxBaseAmount', 'maxQuoteAmount', 'minLpOut', 'minRatio', 'maxRatio'] as const) {
    const amount = getScalar(terms.get(field), 'numeric');
    verifyPreparedValue(
      amount && isPositiveDecimal(amount) && decimalToUnits(amount) === decimalToUnits(expected[field]),
      'The prepared deposit limits differ from the review',
    );
  }
  const holdings = [preparation.holdings.baseHoldingCid, preparation.holdings.quoteHoldingCid];
  verifyPreparedValue(
    consumedInputs.every(({ contractId }) => holdings.includes(contractId)),
    'The deposit consumes a contract other than its input holdings',
  );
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
