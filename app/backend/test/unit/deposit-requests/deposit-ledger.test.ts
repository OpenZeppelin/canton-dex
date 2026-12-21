import { REQUEST_LIQUIDITY_DEPOSIT_CHOICE } from '@canton-dex/shared';
import { afterEach, beforeEach, assert, expect, it, vi } from 'vitest';
import { signingWindowMs } from '../../../src/canton/helpers.js';
import { depositLedger } from '../../../src/deposits/deposit-ledger.js';
import type { VerifiedParty } from '../../../src/onboarding/workflow.js';
import * as ledger from '../../../src/canton/ledger.js';
import * as venue from '../../../src/venue/pools.js';
import type { Caller } from '../../../src/iam/authentication.js';
import { createFakeLedger } from '../../ledger-fixture.js';
import * as fixture from '../../deposit-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';

const { allocations, createDepositHolding, depositTerms } = fixture;
const trader = { accessToken: 'trader-token' } as Caller;
const party = { wallet: 'cip103', partyId: 'trader', synchronizerId: 'sync' } as const;
const registeredParty = { ...party, wallet: 'snap', publicKey: 'key' } as const;
beforeEach(() => {
  vi.spyOn(venue, 'loadSynchronizerId').mockResolvedValue('sync');
});
afterEach(() => vi.restoreAllMocks());

async function prepareDeposit(signer: VerifiedParty = party) {
  const pool = await depositLedger.findDepositPool(signer.partyId, fixture.depositPoolId);
  assert.isDefined(pool);
  return depositLedger.prepareDeposit(trader, signer, pool, depositTerms);
}

it('requires a matching grant and a unique pool state', async () => {
  fixture.mockDepositVenue(party.partyId, ['state-1', 'state-2']);
  await expect(depositLedger.findDepositPool('someone-else', fixture.depositPoolId)).resolves.toBeUndefined();
  await expect(depositLedger.findDepositPool('trader', fixture.depositPoolId)).rejects.toThrow(
    'current pool configuration and reserves',
  );
});

it('leaves holding selection to the linked wallet and names the pool instruments', async () => {
  const { listHoldings, lookup } = fixture.mockDepositVenue();
  const preparation = await prepareDeposit();
  assert(preparation.wallet === 'cip103');
  expect(listHoldings).not.toHaveBeenCalled();
  expect(lookup).toHaveBeenCalledOnce();
  expect(preparation.command).toMatchObject({ partyId: party.partyId, configCid: 'config' });
  expect(preparation.instruments).toEqual({ base: { admin: 'issuer', id: 'A' }, quote: { admin: 'issuer', id: 'B' } });
  const disclosed = preparation.command.disclosedContracts.map(({ contractId }) => contractId);
  expect(disclosed).toEqual(['access', fixture.depositPoolId, 'config', 'rules']);
});

it('prepares the reviewed Snap exercise only with spendable funds on the trader participant', async () => {
  const { listHoldings } = fixture.mockDepositVenue();
  const { api, transport } = createFakeLedger({
    'POST /v2/interactive-submission/prepare': { preparedTransaction: 'tx', preparedTransactionHash: 'hash' },
  });
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(depositTerms.settlementDeadline) - signingWindowMs);
  vi.spyOn(ledger, 'createLedgerForCaller').mockReturnValue(api);
  const lock = { holders: ['issuer'], expiresAt: null, expiresAfter: null, context: null };
  listHoldings.mockResolvedValueOnce([
    createDepositHolding('locked', 'A', '7', party.partyId, lock),
    createDepositHolding('part1', 'A', '1'),
    createDepositHolding('part2', 'A', '1'),
    createDepositHolding('quote', 'B', '6'),
  ]);
  await expect(prepareDeposit(registeredParty)).rejects.toThrow('one available holding of at least 2 A');
  expect(transport.post).not.toHaveBeenCalled();
  expect(listHoldings).toHaveBeenCalledWith(api, party.partyId);
  listHoldings.mockResolvedValueOnce([
    createDepositHolding('foreign', 'A', '10', 'another-trader'),
    { ...createDepositHolding('forged', 'A', '10'), signatories: [party.partyId] },
    createDepositHolding('base', 'A', '5'),
    createDepositHolding('quote', 'B', '6'),
  ]);
  const preparation = await prepareDeposit(registeredParty);
  assert(preparation.wallet === 'snap');
  expect(preparation.holdings).toEqual({ baseHoldingCid: 'base', quoteHoldingCid: 'quote' });
  const commands = [{ ExerciseCommand: { choiceArgument: { terms: depositTerms } } }];
  expect(transport.post.mock.lastCall?.[1]).toMatchObject({
    body: { commandId: depositTerms.requestId, maxRecordTime: depositTerms.settlementDeadline, commands },
  });
});

const command = { partyId: 'trader', grantContractId: 'grant', grantTemplateId: venueTemplates.access.id };
const query = {
  beginOffset: 10,
  preparation: { requestId: depositTerms.requestId, command },
  settlementId:
    'deposit:deposit-1:20000000000:60000000000:29850000000:29850000000:30150000000:1796383800000000' as const,
};
const result = { ...allocations, trader: command.partyId, terms: depositTerms };
const withTerms = (changes: Partial<typeof depositTerms>) => ({
  exerciseResult: { ...result, terms: { ...depositTerms, ...changes } },
});
const exercise = {
  templateId: venueTemplates.access.id,
  contractId: command.grantContractId,
  choice: REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
  actingParties: [command.partyId],
  nodeId: 1,
  exerciseResult: result,
};

function mockDepositHistory(changes: object, pruned = 0) {
  fixture.mockDepositReader();
  vi.spyOn(venue.operatorLedger, 'loadLedgerEnd').mockResolvedValue(12);
  vi.spyOn(venue.operatorLedger.api, 'get').mockResolvedValue({ participantPrunedUpToInclusive: pruned });
  const transaction = { offset: 12, updateId: 'update', events: [{ ExercisedEvent: { ...exercise, ...changes } }] };
  return vi.spyOn(venue.operatorLedger.api, 'post').mockResolvedValue({
    lowestPageOffsetExclusive: Math.max(pruned, query.beginOffset),
    highestPageOffsetInclusive: 12,
    updates: [{ update: { Transaction: { value: transaction } } }],
  });
}

it('recovers all three allocations and venue order without a submitting party command ID', async () => {
  const post = mockDepositHistory(withTerms({ minRatio: '2.9850000000' }));
  const order = { updateId: 'update', ledgerOffset: 12, nodeId: 1 };
  await expect(depositLedger.findDepositAllocations(query)).resolves.toEqual({ ...allocations, ...order });
  const cumulative = [{ identifierFilter: { TemplateFilter: { value: { templateId: venueTemplates.access.query } } } }];
  const eventFormat = { verbose: true, filtersByParty: { dvv: { cumulative } } };
  const includeTransactions = { transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS', eventFormat };
  expect(post.mock.calls[0]).toMatchObject([
    '/v2/updates/get-updates-page',
    { body: { updateFormat: { includeTransactions } } },
  ]);
});

it.each([
  ['another grant', { contractId: 'other' }],
  ['another template', { templateId: 'other:Pool:PoolAccess' }],
  ['another actor', { actingParties: ['other'] }],
  ['another request', withTerms({ requestId: 'other' })],
  ['another budget', withTerms({ maxQuoteAmount: '8' })],
  ['one extra microsecond', withTerms({ settlementDeadline: '2026-12-04T11:30:00.000001Z' })],
])('ignores a deposit with %s', async (_case, changed) => {
  mockDepositHistory(changed);
  await expect(depositLedger.findDepositAllocations(query)).resolves.toBeUndefined();
});

it('keeps an unresolved deposit pending when the venue history is pruned', async () => {
  mockDepositHistory({ contractId: 'other' }, 11);
  await expect(depositLedger.findDepositAllocations(query)).rejects.toMatchObject({ status: 503 });
});
