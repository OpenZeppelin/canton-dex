import { REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE } from '@canton-dex/shared';
import { afterEach, beforeEach, assert, describe, expect, it, vi } from 'vitest';
import { signingWindowMs } from '../../../src/canton/helpers.js';
import * as ledger from '../../../src/canton/ledger.js';
import * as venue from '../../../src/venue/pools.js';
import { venueTemplates } from '../../venue-fixture.js';
import type { Caller } from '../../../src/iam/authentication.js';
import type { VerifiedParty } from '../../../src/onboarding/workflow.js';
import { withdrawalLedger } from '../../../src/withdrawals/withdrawal-ledger.js';
import * as fixture from '../../deposit-fixture.js';
import { createFakeLedger } from '../../ledger-fixture.js';

const { createDepositHolding } = fixture;
const trader = { accessToken: 'trader-token' } as Caller;
const party = { wallet: 'cip103', partyId: 'trader', synchronizerId: 'sync' } as const;
const registeredParty = { ...party, wallet: 'snap', publicKey: 'key' } as const;
const lpId = `lp:${fixture.depositPoolId}`;
const terms = {
  requestId: 'withdrawal-1',
  lpAmount: '2',
  minBaseOut: '1.99',
  minQuoteOut: '5.97',
  settlementDeadline: '2026-12-04T11:30:00.000Z',
};
beforeEach(() => {
  vi.spyOn(venue, 'loadSynchronizerId').mockResolvedValue('sync');
});
afterEach(() => vi.restoreAllMocks());

async function prepareWithdrawal(signer: VerifiedParty = party) {
  const pool = await withdrawalLedger.findWithdrawalPool(signer.partyId, fixture.depositPoolId);
  assert.isDefined(pool);
  return withdrawalLedger.prepareWithdrawal(trader, signer, pool, terms);
}

it('leaves LP holding selection to the linked wallet and names the LP instrument', async () => {
  const { listHoldings } = fixture.mockDepositVenue();
  const preparation = await prepareWithdrawal();
  assert(preparation.wallet === 'cip103');
  expect(listHoldings).not.toHaveBeenCalled();
  expect(preparation.lpInstrument).toEqual({ admin: 'dvv', id: lpId });
  expect(preparation.command).toMatchObject({ partyId: party.partyId, configCid: 'config' });
});

it('prepares the reviewed Snap exercise with one LP holding of the trader that covers the amount', async () => {
  const { listHoldings } = fixture.mockDepositVenue();
  const { api, transport } = createFakeLedger({
    'POST /v2/interactive-submission/prepare': { preparedTransaction: 'tx', preparedTransactionHash: 'hash' },
  });
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(terms.settlementDeadline) - signingWindowMs);
  vi.spyOn(ledger, 'createLedgerForCaller').mockReturnValue(api);
  const createLpHolding = (contractId: string, amount: string, owner?: string) => {
    const holding = createDepositHolding(contractId, lpId, amount, owner);
    const signatories = ['dvv', holding.view.account.owner];
    return { ...holding, signatories, view: { ...holding.view, instrumentId: { admin: 'dvv', id: lpId } } };
  };
  listHoldings.mockResolvedValueOnce([
    createLpHolding('small', '1'),
    createLpHolding('foreign', '9', 'another-trader'),
  ]);
  await expect(prepareWithdrawal(registeredParty)).rejects.toThrow(`one available holding of at least 2 ${lpId}`);
  expect(transport.post).not.toHaveBeenCalled();

  listHoldings.mockResolvedValueOnce([createLpHolding('small', '1'), createLpHolding('lp', '3')]);
  const preparation = await prepareWithdrawal(registeredParty);
  assert(preparation.wallet === 'snap');
  expect(preparation.holdings).toEqual({ lpHoldingCid: 'lp' });
  const choiceArgument = { lpHoldingCid: 'lp', configCid: 'config', terms };
  const commands = [{ ExerciseCommand: { choice: REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE, choiceArgument } }];
  expect(transport.post.mock.lastCall?.[1]).toMatchObject({
    body: { commandId: terms.requestId, maxRecordTime: terms.settlementDeadline, commands },
  });
});

describe('the venue history', () => {
  const command = { partyId: 'trader', grantContractId: 'grant', grantTemplateId: venueTemplates.access.id };
  const query = {
    beginOffset: 10,
    preparation: { requestId: terms.requestId, command },
    settlementId: 'withdrawal:withdrawal-1:20000000000:19900000000:59700000000:1796383800000000' as const,
  };
  // Canton renders every Decimal with ten places.
  const ledgerTerms = { ...terms, lpAmount: '2.0000000000', minBaseOut: '1.9900000000', minQuoteOut: '5.9700000000' };
  const exercise = {
    templateId: venueTemplates.access.id,
    contractId: command.grantContractId,
    choice: REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE,
    actingParties: [command.partyId],
    nodeId: 1,
    exerciseResult: { ...fixture.allocations, trader: command.partyId, terms: ledgerTerms },
  };

  function mockWithdrawalHistory(changes: object) {
    fixture.mockDepositReader();
    vi.spyOn(venue.operatorLedger, 'loadLedgerEnd').mockResolvedValue(12);
    vi.spyOn(venue.operatorLedger.api, 'get').mockResolvedValue({ participantPrunedUpToInclusive: 0 });
    const transaction = { offset: 12, updateId: 'update', events: [{ ExercisedEvent: { ...exercise, ...changes } }] };
    vi.spyOn(venue.operatorLedger.api, 'post').mockResolvedValue({
      lowestPageOffsetExclusive: query.beginOffset,
      highestPageOffsetInclusive: 12,
      updates: [{ update: { Transaction: { value: transaction } } }],
    });
  }

  it('recovers the three allocations of the signed withdrawal from terms as Canton renders them', async () => {
    mockWithdrawalHistory({});
    await expect(withdrawalLedger.findWithdrawalAllocations(query)).resolves.toEqual({
      ...fixture.allocations,
      updateId: 'update',
      ledgerOffset: 12,
      nodeId: 1,
    });
  });

  it.each([
    ['the deposit choice', { choice: 'PoolAccess_RequestLiquidityDeposit' }],
    ['another minimum', { exerciseResult: { ...exercise.exerciseResult, terms: { ...ledgerTerms, minBaseOut: '1' } } }],
  ])('ignores an exercise with %s', async (_label, changes) => {
    mockWithdrawalHistory(changes);
    await expect(withdrawalLedger.findWithdrawalAllocations(query)).resolves.toBeUndefined();
  });
});
