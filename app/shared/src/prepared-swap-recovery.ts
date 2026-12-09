import { isPositiveDecimal, isSameAmount, type TokenAmount } from './api/amounts.js';
import { toTimestampMicros } from './api/helpers.js';
import {
  ALLOCATION_INTERFACE_ID,
  ALLOCATION_SENDER_SIDE,
  ALLOCATION_WITHDRAW_CHOICE,
  toSwapRecoveryCommandId,
  verifySwapRecovery,
  type SnapSwapRecoveryPreparation,
  type SwapRecovery,
  type SwapRequest,
} from './api/swaps.js';
import {
  getRecordFields,
  getScalar,
  isOnlyParty,
  verifyPreparedExercise,
  verifyPreparedValue,
} from './prepared-claim.js';
import { getOptionalValue, toQualifiedId, isEmptyAllocationArgs, isPreparedSynchronizer } from './helpers.js';

export async function verifyPreparedSwapRecovery(
  preparation: SnapSwapRecoveryPreparation,
  reviewed: SwapRequest,
  leg: SwapRecovery['leg'],
  partyId: string,
): Promise<{ hash: Uint8Array<ArrayBuffer>; amounts: TokenAmount[] }> {
  const contractId = verifySwapRecovery(preparation, reviewed, leg, partyId);
  const { snap, commandId, synchronizerId, allocationInterfaceId, disclosedContract } = preparation;
  const { root, metadata, inputs, consumedInputs, hash } = await verifyPreparedExercise(snap, partyId, 'swap recovery');
  const expires = toTimestampMicros(snap.expiresAt);
  verifyPreparedValue(
    metadata.maxRecordTime === expires && expires > BigInt(Date.now()) * 1000n,
    'The swap recovery signing window has expired or differs from the venue response',
  );
  const args = getRecordFields(root.chosenValue);
  const actors = args.get('actors')?.sum;
  const allocation = inputs.find((input) => input.contractId === contractId);
  verifyPreparedValue(
    commandId === (await toSwapRecoveryCommandId(contractId)) &&
      metadata.submitterInfo?.commandId === commandId &&
      isPreparedSynchronizer(metadata.synchronizerId, synchronizerId) &&
      root.contractId === contractId &&
      root.choiceId === ALLOCATION_WITHDRAW_CHOICE &&
      !root.consuming &&
      root.interfaceId &&
      ALLOCATION_INTERFACE_ID.endsWith(`:${root.interfaceId.moduleName}:${root.interfaceId.entityName}`) &&
      toQualifiedId(root.interfaceId) === allocationInterfaceId &&
      toQualifiedId(root.templateId) === disclosedContract.templateId &&
      allocation &&
      toQualifiedId(allocation.templateId) === disclosedContract.templateId &&
      isOnlyParty(root.actingParties, partyId) &&
      actors?.oneofKind === 'list' &&
      actors.list.elements.length === 1 &&
      getScalar(actors.list.elements[0], 'party') === partyId &&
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
      getScalar(getOptionalValue(settlement.get('cid')), 'contractId') === reviewed.poolId &&
      getScalar(getOptionalValue(getRecordFields(spec.get('authorizer')).get('owner')), 'party') === partyId &&
      committed?.oneofKind === 'bool' &&
      committed.bool &&
      getScalar(getOptionalValue(spec.get('settlementDeadline')), 'timestamp') ===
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
      side.enum.constructor === ALLOCATION_SENDER_SIDE &&
      getScalar(fixedLeg.get('transferLegId'), 'text') === 'input-swap' &&
      instrumentId &&
      amount &&
      isPositiveDecimal(amount) &&
      isSameAmount(amount, reviewed.terms.amountIn),
    'The input allocation does not carry the reviewed swap amount',
  );
  return { hash, amounts: [{ instrumentId, amount: reviewed.terms.amountIn }] };
}
