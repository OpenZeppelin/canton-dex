import {
  ALLOCATION_WITHDRAW_CHOICE,
  toSwapRecoveryCommandId,
  toSwapSettlementId,
  type SwapRecoveryPreparation,
  type SwapRecovery,
  type SwapRequest,
} from '@canton-dex/shared';
import { bytesToBase64 } from '@canton-dex/shared/bytes';
import { computePreparedTransactionHash } from '@canton-dex/shared/prepared-claim';
import { verifyPreparedSwapRecovery } from '@canton-dex/shared/prepared-request';
import { Exercise, PreparedTransaction, Value } from '@canton-network/core-ledger-proto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cid, expiresAt, traderPartyId as partyId } from '../../prepared-request-fixture.js';

const terms = {
  requestId: 'swap-test',
  direction: 'BaseToQuote',
  amountIn: '2',
  minOut: '5',
  settlementDeadline: '2026-01-01T00:00:00Z',
} as const;
const reviewed: SwapRequest = {
  partyId,
  terms,
  poolId: cid('01'),
  inputAllocation: cid('02'),
  outputAllocation: cid('03'),
  grantCid: cid('04'),
  createdAt: '2025-12-31T23:58:00Z',
  swapId: toSwapSettlementId(terms),
  inputReturned: false,
  outputReleased: false,
};
const holdingCid = cid('05');
const allocation = {
  packageId: 'aa'.repeat(32),
  moduleName: 'OpenZeppelin.Token.Cip112.V1.Allocation',
  entityName: 'TokenAllocation',
};
const holding = { ...allocation, moduleName: 'OpenZeppelin.Token.Cip112.V1.Holding', entityName: 'TokenHolding' };
const allocationInterface = {
  packageId: 'bb'.repeat(32),
  moduleName: 'Splice.Api.Token.AllocationV2',
  entityName: 'Allocation',
};
const micros = (date: string) => BigInt(Date.parse(date)) * 1000n;

const record = (fields: Record<string, Value>) =>
  Value.create({
    sum: {
      oneofKind: 'record',
      record: { fields: Object.entries(fields).map(([label, value]) => ({ label, value })) },
    },
  });
const list = (elements: Value[]) => Value.create({ sum: { oneofKind: 'list', list: { elements } } });
const optional = (value: Value) => Value.create({ sum: { oneofKind: 'optional', optional: { value } } });
const emptyMap = record({ values: Value.fromJson({ textMap: {} }) });
const extraArgs = record({ context: emptyMap, meta: emptyMap });

async function createPreparedSwapRecovery(
  leg: SwapRecovery['leg'],
  changes: Partial<{
    swapId: string;
    pool: string;
    owner: string;
    signedAmount: string;
    deadline: string;
    archived: string[];
    actors: string[];
    side: string;
    committed: boolean;
  }> = {},
): Promise<SwapRecoveryPreparation> {
  const input = leg === 'input';
  const allocationCid = input ? reviewed.inputAllocation : reviewed.outputAllocation;
  const commandId = await toSwapRecoveryCommandId(allocationCid);
  const lockedHoldingCids = input ? [holdingCid] : [];
  const fixedLeg = record({
    transferLegId: Value.fromJson({ text: 'input-swap' }),
    side: Value.fromJson({ enum: { constructor: changes.side ?? 'SenderSide' } }),
    amount: Value.fromJson({ numeric: changes.signedAmount ?? terms.amountIn }),
    instrumentId: Value.fromJson({ text: 'BASE' }),
  });
  const state = record({
    settlement: record({
      id: Value.fromJson({ text: changes.swapId ?? reviewed.swapId }),
      cid: optional(Value.fromJson({ contractId: changes.pool ?? reviewed.poolId })),
    }),
    allocation: record({
      authorizer: record({ owner: optional(Value.fromJson({ party: changes.owner ?? partyId })) }),
      settlementDeadline: optional(
        Value.fromJson({ timestamp: micros(changes.deadline ?? terms.settlementDeadline).toString() }),
      ),
      committed: Value.fromJson({ bool: changes.committed ?? true }),
      transferLegSides: list(input ? [fixedLeg] : []),
    }),
    lockedHoldingCids: list(lockedHoldingCids.map((contractId) => Value.fromJson({ contractId }))),
  });
  const archived = changes.archived ?? [allocationCid, ...lockedHoldingCids];
  const exercise = (contractId: string, options: Partial<Exercise>) =>
    Exercise.create({
      lfVersion: '2.1',
      packageName: 'openzeppelin-token-cip112-v1',
      templateId: contractId === allocationCid ? allocation : holding,
      contractId,
      actingParties: [partyId],
      ...options,
    });
  const exercises = [
    exercise(allocationCid, {
      interfaceId: allocationInterface,
      choiceId: ALLOCATION_WITHDRAW_CHOICE,
      children: archived.map((_, i) => String(i + 1)),
      chosenValue: record({
        actors: list((changes.actors ?? [partyId]).map((party) => Value.fromJson({ party }))),
        extraArgs,
      }),
    }),
    ...archived.map((contractId) =>
      exercise(contractId, { choiceId: 'Archive', consuming: true, chosenValue: record({}) }),
    ),
  ];
  const transaction = PreparedTransaction.create({
    transaction: {
      version: '2.1',
      roots: ['0'],
      nodes: exercises.map((exercise, i) => ({
        nodeId: String(i),
        versionedNode: { oneofKind: 'v1', v1: { nodeType: { oneofKind: 'exercise', exercise } } },
      })),
      nodeSeeds: exercises.map((_, nodeId) => ({ nodeId, seed: new Uint8Array(32) })),
    },
    metadata: {
      submitterInfo: { actAs: [partyId], commandId },
      synchronizerId: 'sync',
      transactionUuid: '00000000-0000-0000-0000-000000000000',
      preparationTime: 1n,
      maxRecordTime: micros(expiresAt),
      inputContracts: [
        {
          contract: {
            oneofKind: 'v1',
            v1: {
              lfVersion: '2.1',
              contractId: allocationCid,
              packageName: 'openzeppelin-token-cip112-v1',
              signatories: [partyId],
              stakeholders: [partyId],
              templateId: allocation,
              argument: record({ state }),
            },
          },
        },
      ],
    },
  });
  const preparedTransaction = bytesToBase64(PreparedTransaction.toBinary(transaction));
  return {
    leg,
    inputAllocation: reviewed.inputAllocation,
    reportedAtMs: Date.parse(expiresAt) - 1_000,
    commandId,
    synchronizerId: 'sync',
    allocationInterfaceId: `${allocationInterface.packageId}:${allocationInterface.moduleName}:${allocationInterface.entityName}`,
    disclosedContract: {
      contractId: allocationCid,
      templateId: `${allocation.packageId}:${allocation.moduleName}:${allocation.entityName}`,
      createdEventBlob: 'disclosure',
    },
    snap: {
      preparedTransaction,
      hash: bytesToBase64(await computePreparedTransactionHash(preparedTransaction)),
      expiresAt,
    },
  };
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expiresAt) + 60_000);
});
afterEach(() => vi.restoreAllMocks());

it.each(['input', 'output'] as const)('verifies the %s withdrawal and the amount to show the signer', async (leg) => {
  const preparation = await createPreparedSwapRecovery(leg);
  const { hash, amounts } = await verifyPreparedSwapRecovery(preparation, reviewed, leg, partyId);
  expect(bytesToBase64(hash)).toBe(preparation.snap.hash);
  expect(amounts).toEqual(leg === 'input' ? [{ instrumentId: 'BASE', amount: terms.amountIn }] : []);
});

it.each<[string, NonNullable<Parameters<typeof createPreparedSwapRecovery>[1]>, RegExp]>([
  ['another swap', { swapId: 'other' }, /does not match the reviewed swap/],
  ['another pool', { pool: cid('08') }, /does not match the reviewed swap/],
  ['another authorizer', { owner: 'other' }, /does not match the reviewed swap/],
  ['another deadline', { deadline: '2025-12-31T23:59:00Z' }, /does not match the reviewed swap/],
  ['an uncommitted allocation', { committed: false }, /does not match the reviewed swap/],
  ['another amount', { signedAmount: '1' }, /reviewed swap amount/],
  ['a receiver leg', { side: 'ReceiverSide' }, /reviewed swap amount/],
  ['another actor', { actors: ['other'] }, /withdraw the selected allocation as this trader/],
  ['a different locked holding', { archived: [reviewed.inputAllocation, cid('06')] }, /archive only/],
  ['a missing holding archive', { archived: [reviewed.inputAllocation] }, /archive only/],
])('refuses a rehashed withdrawal with %s', async (_name, changes, error) => {
  const preparation = await createPreparedSwapRecovery('input', changes);
  await expect(verifyPreparedSwapRecovery(preparation, reviewed, 'input', partyId)).rejects.toThrow(error);
});

it('refuses a response hash from another withdrawal', async () => {
  const [input, output] = await Promise.all([
    createPreparedSwapRecovery('input'),
    createPreparedSwapRecovery('output'),
  ]);
  input.snap.hash = output.snap.hash;
  await expect(verifyPreparedSwapRecovery(input, reviewed, 'input', partyId)).rejects.toThrow(/hash/);
});
