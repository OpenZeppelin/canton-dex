import { ALLOCATION_WITHDRAW_CHOICE, toSwapRecoveryCommandId, toSwapSettlementId } from '@canton-dex/shared';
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
const reviewed = {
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
const packageId = 'aa'.repeat(32);
const allocation = { packageId, moduleName: 'OpenZeppelin.Token.Cip112.V1.Allocation', entityName: 'TokenAllocation' };
const holding = { packageId, moduleName: 'OpenZeppelin.Token.Cip112.V1.Holding', entityName: 'TokenHolding' };
const allocationInterface = {
  packageId: 'bb'.repeat(32),
  moduleName: 'Splice.Api.Token.AllocationV2',
  entityName: 'Allocation',
};
const qualified = (id: typeof allocation) => `${id.packageId}:${id.moduleName}:${id.entityName}`;
const micros = (date: string) => BigInt(Date.parse(date)) * 1000n;
type Json = Parameters<typeof Value.fromJson>[0];
const record = (fields: Record<string, Json>) => ({
  record: { fields: Object.entries(fields).map(([label, value]) => ({ label, value })) },
});
const list = (elements: Json[]) => ({ list: { elements } });
const optional = (value: Json) => ({ optional: { value } });
const emptyMap = record({ values: { textMap: {} } });
const extraArgs = record({ context: emptyMap, meta: emptyMap });
type Changes = Partial<Record<'swapId' | 'pool' | 'owner' | 'signedAmount' | 'deadline' | 'side', string>> &
  Partial<{ archived: string[]; actors: string[]; committed: boolean }>;

async function createPreparedSwapRecovery(leg: 'input' | 'output', changes: Changes = {}) {
  const input = leg === 'input';
  const allocationCid = input ? reviewed.inputAllocation : reviewed.outputAllocation;
  const commandId = await toSwapRecoveryCommandId(allocationCid);
  const lockedHoldingCids = input ? [cid('05')] : [];
  const fixedLeg = record({
    transferLegId: { text: 'input-swap' },
    side: { enum: { constructor: changes.side ?? 'SenderSide' } },
    amount: { numeric: changes.signedAmount ?? terms.amountIn },
    instrumentId: { text: 'BASE' },
  });
  const state = record({
    settlement: record({
      id: { text: changes.swapId ?? reviewed.swapId },
      cid: optional({ contractId: changes.pool ?? reviewed.poolId }),
    }),
    allocation: record({
      authorizer: record({ owner: optional({ party: changes.owner ?? partyId }) }),
      settlementDeadline: optional({ timestamp: micros(changes.deadline ?? terms.settlementDeadline).toString() }),
      committed: { bool: changes.committed ?? true },
      transferLegSides: list(input ? [fixedLeg] : []),
    }),
    lockedHoldingCids: list(lockedHoldingCids.map((contractId) => ({ contractId }))),
  });
  const archived = changes.archived ?? [allocationCid, ...lockedHoldingCids];
  const contract = (contractId: string) => ({
    lfVersion: '2.1',
    packageName: 'openzeppelin-token-cip112-v1',
    templateId: contractId === allocationCid ? allocation : holding,
    contractId,
  });
  const exercise = (contractId: string, options: Partial<Exercise>) =>
    Exercise.create({ ...contract(contractId), actingParties: [partyId], ...options });
  const actors = list((changes.actors ?? [partyId]).map((party) => ({ party })));
  const archive = { choiceId: 'Archive', consuming: true, chosenValue: Value.fromJson(record({})) };
  const nodes = [
    exercise(allocationCid, {
      interfaceId: allocationInterface,
      choiceId: ALLOCATION_WITHDRAW_CHOICE,
      children: archived.map((_, i) => String(i + 1)),
      chosenValue: Value.fromJson(record({ actors, extraArgs })),
    }),
    ...archived.map((contractId) => exercise(contractId, archive)),
  ].map((exercise, i) => ({
    nodeId: String(i),
    versionedNode: { oneofKind: 'v1' as const, v1: { nodeType: { oneofKind: 'exercise' as const, exercise } } },
  }));
  const nodeSeeds = nodes.map((_, nodeId) => ({ nodeId, seed: new Uint8Array(32) }));
  const argument = Value.fromJson(record({ state }));
  const v1 = { ...contract(allocationCid), signatories: [partyId], stakeholders: [partyId], argument };
  const transaction = PreparedTransaction.create({
    transaction: { version: '2.1', roots: ['0'], nodes, nodeSeeds },
    metadata: {
      submitterInfo: { actAs: [partyId], commandId },
      synchronizerId: 'sync',
      transactionUuid: '00000000-0000-0000-0000-000000000000',
      preparationTime: 1n,
      maxRecordTime: micros(expiresAt),
      inputContracts: [{ contract: { oneofKind: 'v1', v1 } }],
    },
  });
  const preparedTransaction = bytesToBase64(PreparedTransaction.toBinary(transaction));
  const hash = bytesToBase64(await computePreparedTransactionHash(preparedTransaction));
  return {
    leg,
    inputAllocation: reviewed.inputAllocation,
    reportedAtMs: Date.parse(expiresAt) - 1_000,
    commandId,
    synchronizerId: 'sync',
    allocationInterfaceId: qualified(allocationInterface),
    disclosedContract: { contractId: allocationCid, templateId: qualified(allocation), createdEventBlob: 'disclosure' },
    snap: { preparedTransaction, hash, expiresAt },
  };
}

beforeEach(() => void vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expiresAt) + 60_000));
afterEach(() => vi.restoreAllMocks());

it.each(['input', 'output'] as const)('verifies the %s withdrawal and the amount to show the signer', async (leg) => {
  const preparation = await createPreparedSwapRecovery(leg);
  const { hash, amounts } = await verifyPreparedSwapRecovery(preparation, reviewed, leg, partyId);
  expect(bytesToBase64(hash)).toBe(preparation.snap.hash);
  expect(amounts).toEqual(leg === 'input' ? [{ instrumentId: 'BASE', amount: terms.amountIn }] : []);
});

it.each<[string, Changes, RegExp]>([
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
  const input = await createPreparedSwapRecovery('input');
  input.snap.hash = (await createPreparedSwapRecovery('output')).snap.hash;
  await expect(verifyPreparedSwapRecovery(input, reviewed, 'input', partyId)).rejects.toThrow(/hash/);
});
