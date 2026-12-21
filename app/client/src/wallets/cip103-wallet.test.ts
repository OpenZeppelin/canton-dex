import {
  ALLOCATION_INTERFACE_ID,
  createLiquidityExercise,
  createSwapExercise,
  createAllocationWithdrawalExercise,
  HOLDING_INTERFACE_ID,
  REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
  REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE,
  toDepositTerms,
  toSwapSettlementId,
  toWithdrawalTerms,
} from '@canton-dex/shared';
import { expect, it, vi } from 'vitest';
import {
  cip103Deposit,
  cip103Withdrawal,
  createFakeCip103Wallet,
  recordedSwap,
  snapRecovery,
  snapDeposit,
  snapWithdrawal,
} from '../test-support.js';
import {
  approveCip103LiquidityRequest,
  approveCip103Swap,
  approveCip103SwapRecovery,
  createLedgerReader,
  listCip103Balances,
} from './cip103-wallet.js';

const { command, quote, requestId } = cip103Deposit;
const { partyId, grantContractId: contractId, grantTemplateId: templateId } = command;
const account = { partyId, primary: true, disabled: false };
const grant = { contractId, templateId, createArgument: { poolCid: quote.input.poolId, trader: partyId } };
const holding = (
  holdingId: string,
  id: string,
  amount: string,
  lock: object | null = null,
  admin = 'issuer',
  signatories = [admin, partyId],
) => {
  const viewValue = {
    account: { owner: partyId, provider: null, id: '' },
    instrumentId: { admin, id },
    amount,
    lock,
  };
  const createdEvent = { contractId: holdingId, signatories, interfaceViews: [{ viewValue }] };
  return { contractEntry: { JsActiveContract: { createdEvent } } };
};
const lockedBase = holding('locked', 'BASE', '100', { holders: ['issuer'] });
const funded = [
  lockedBase,
  holding('small', 'BASE', '9.99'),
  holding('base', 'BASE', '10'),
  holding('quote', 'QUOTE', '15'),
];

const activeGrant = { created: { createdEvent: grant } };
function connectCip103Wallet(accounts = [account], response: unknown = activeGrant, holdings = funded) {
  const ledgerApi = vi.fn().mockImplementation(({ resource }: { resource: string }) => {
    if (resource === '/v2/state/ledger-end') return Promise.resolve({ offset: 42 });
    return Promise.resolve(resource === '/v2/state/active-contracts' ? holdings : response);
  });
  const wallet = createFakeCip103Wallet(createLedgerReader(new AbortController().signal, ledgerApi));
  wallet.listAccounts.mockResolvedValue(accounts);
  return { wallet, ledgerApi, onBeforeApproval: vi.fn() };
}

it('reports the largest unlocked holding separately from the total without requesting approval', async () => {
  const { wallet } = connectCip103Wallet();
  await expect(listCip103Balances(wallet, partyId)).resolves.toEqual([
    { admin: 'issuer', instrumentId: 'BASE', available: '19.99', locked: '100', largestUnlocked: '10' },
    { admin: 'issuer', instrumentId: 'QUOTE', available: '15', locked: '0', largestUnlocked: '15' },
  ]);
  expect(wallet.approveTransaction).not.toHaveBeenCalled();
});

it('leaves out of the balances a holding its named admin did not sign', async () => {
  const forged = holding('forged', 'BASE', '1000', null, 'issuer', [partyId]);
  const { wallet } = connectCip103Wallet([account], activeGrant, [forged, ...funded]);
  await expect(listCip103Balances(wallet, partyId)).resolves.toEqual([
    { admin: 'issuer', instrumentId: 'BASE', available: '19.99', locked: '100', largestUnlocked: '10' },
    { admin: 'issuer', instrumentId: 'QUOTE', available: '15', locked: '0', largestUnlocked: '15' },
  ]);
});

it('does not query the participant for another wallet account', async () => {
  const { wallet, ledgerApi } = connectCip103Wallet([]);
  await expect(listCip103Balances(wallet, partyId)).rejects.toThrow('Select the linked party');
  expect(ledgerApi).not.toHaveBeenCalled();
});

it('checks its own grant and holdings on the participant and approves only the reviewed terms', async () => {
  const { wallet, ledgerApi, onBeforeApproval } = connectCip103Wallet();
  const unreviewed = {
    ...command,
    commandId: 'other',
    choiceArgument: { terms: { minLpOut: '1' }, lpAllocationArgs: { meta: 'extra' } },
  };
  const late = vi.fn();
  const preparation = { ...cip103Deposit, command: unreviewed };
  await approveCip103LiquidityRequest(
    wallet,
    { kind: 'deposit', preparation, reviewed: quote },
    partyId,
    onBeforeApproval,
    late,
  );
  const filtersFor = (identifierFilter: object) => ({ [partyId]: { cumulative: [{ identifierFilter }] } });
  expect(ledgerApi).toHaveBeenCalledWith({
    requestMethod: 'post',
    resource: '/v2/events/events-by-contract-id',
    body: { contractId, eventFormat: { verbose: true, filtersByParty: filtersFor({ WildcardFilter: { value: {} } }) } },
  });
  const interfaceFilter = { interfaceId: HOLDING_INTERFACE_ID, includeInterfaceView: true };
  expect(ledgerApi).toHaveBeenCalledWith({
    requestMethod: 'post',
    resource: '/v2/state/active-contracts',
    body: {
      activeAtOffset: 42,
      eventFormat: { verbose: true, filtersByParty: filtersFor({ InterfaceFilter: { value: interfaceFilter } }) },
    },
  });
  expect(onBeforeApproval).toHaveBeenCalledBefore(wallet.approveTransaction);
  const holdings = { baseHoldingCid: 'base', quoteHoldingCid: 'quote' };
  expect(wallet.approveTransaction).toHaveBeenCalledExactlyOnceWith(
    {
      commandId: requestId,
      actAs: [partyId],
      synchronizerId: 'sync',
      disclosedContracts: command.disclosedContracts,
      commands: [
        createLiquidityExercise(command, REQUEST_LIQUIDITY_DEPOSIT_CHOICE, toDepositTerms(requestId, quote), holdings),
      ],
    },
    late,
  );
});

const otherPool = { ...grant, createArgument: { poolCid: 'other', trader: partyId } };
type RefusedDeposit = [
  string,
  Partial<typeof cip103Deposit> | typeof snapDeposit,
  (typeof account)[]?,
  unknown?,
  typeof funded?,
];

it.each<RefusedDeposit>([
  ['a Snap preparation', snapDeposit],
  ['another minimum', { quote: { ...quote, minLpOut: '1' } }],
  ['a different state', { quote: { ...quote, stateCid: 'older-state' } }],
  ['an absent disclosure', { command: { ...command, disclosedContracts: [] } }],
  ['another wallet account', {}, []],
  ['a disabled account', {}, [{ ...account, disabled: true }]],
  ['a non-primary Gateway account', {}, [{ ...account, primary: false }]],
  ['an archived grant', {}, [account], { ...activeGrant, archived: {} }],
  ['a grant for another pool', {}, [account], { created: { createdEvent: otherPool } }],
  ['only a locked base holding', {}, [account], activeGrant, [lockedBase, holding('quote', 'QUOTE', '15')]],
  ['no quote holding that covers the budget', {}, [account], activeGrant, funded.slice(0, 3)],
])('skips the approval prompt for %s', async (_, changes, accounts, response, holdings) => {
  const { wallet, onBeforeApproval } = connectCip103Wallet(accounts, response, holdings);
  const request = { kind: 'deposit', preparation: { ...cip103Deposit, ...changes }, reviewed: quote } as const;
  const approval = approveCip103LiquidityRequest(wallet, request, partyId, onBeforeApproval);
  await expect(approval).rejects.toThrow();
  expect(onBeforeApproval).not.toHaveBeenCalled();
  expect(wallet.approveTransaction).not.toHaveBeenCalled();
});

const createLpHolding = (holdingId: string, amount: string) => holding(holdingId, 'lp:pool', amount, null, 'dvv');

it('approves the reviewed withdrawal with one LP holding its admin signed that covers the amount', async () => {
  const { wallet, onBeforeApproval } = connectCip103Wallet([account], activeGrant, [
    holding('forged', 'lp:pool', '100', null, 'dvv', [partyId]),
    createLpHolding('small', '1'),
    createLpHolding('lp', '2'),
  ]);
  const late = vi.fn();
  const request = { kind: 'withdrawal', preparation: cip103Withdrawal, reviewed: cip103Withdrawal.quote } as const;
  await approveCip103LiquidityRequest(wallet, request, partyId, onBeforeApproval, late);
  const terms = toWithdrawalTerms(requestId, cip103Withdrawal.quote);
  const exercise = createLiquidityExercise(command, REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE, terms, { lpHoldingCid: 'lp' });
  expect(onBeforeApproval).toHaveBeenCalledBefore(wallet.approveTransaction);
  expect(wallet.approveTransaction).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ commands: [exercise] }),
    late,
  );
});

it.each([
  ['a Snap preparation', snapWithdrawal, [createLpHolding('lp', '2')]],
  ['no LP holding that covers the amount', cip103Withdrawal, [createLpHolding('small', '1')]],
  ['a different minimum', { ...cip103Withdrawal, quote: { ...cip103Withdrawal.quote, minBaseOut: '9' } }, []],
])('skips the withdrawal approval prompt for %s', async (_, preparation, holdings) => {
  const { wallet, onBeforeApproval } = connectCip103Wallet([account], activeGrant, holdings);
  const request = { kind: 'withdrawal', preparation, reviewed: cip103Withdrawal.quote } as const;
  const approval = approveCip103LiquidityRequest(wallet, request, partyId, onBeforeApproval);
  await expect(approval).rejects.toThrow();
  expect(onBeforeApproval).not.toHaveBeenCalled();
  expect(wallet.approveTransaction).not.toHaveBeenCalled();
});

const { poolId, terms, inputAllocation } = recordedSwap;
const authorization = { ...cip103Deposit, poolId, minDeadlineMs: 120_000, maxDeadlineMs: 600_000 };
const venueTime = Date.parse(terms.settlementDeadline) - 300_000;
const review = { ...terms, poolId, requestId };

it.each([
  ['BaseToQuote', 'base'],
  ['QuoteToBase', 'quote'],
] as const)('asks for approval of the %s swap with the reviewed terms', async (direction, holdingId) => {
  const { wallet, onBeforeApproval } = connectCip103Wallet();
  const late = vi.fn();
  const altered = { ...authorization, terms: { ...terms, minOut: '0' } };
  const reviewed = { ...review, direction };
  await approveCip103Swap(wallet, altered, reviewed, partyId, onBeforeApproval, late, () => venueTime);
  expect(onBeforeApproval).toHaveBeenCalledBefore(wallet.approveTransaction);
  const commands = [createSwapExercise(command, { ...terms, requestId, direction }, holdingId)];
  const transaction = { commandId: requestId, commands };
  expect(wallet.approveTransaction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(transaction), late);
});

it.each([
  ['a passed deadline', Date.parse(terms.settlementDeadline)],
  ['an excessive TTL', venueTime - 600_000],
] as const)('keeps the wallet closed for %s', async (_, now) => {
  const { wallet } = connectCip103Wallet();
  const approval = approveCip103Swap(wallet, authorization, review, partyId, undefined, undefined, () => now);
  await expect(approval).rejects.toThrow();
  expect(wallet.approveTransaction).not.toHaveBeenCalled();
});

const expired = { ...terms, settlementDeadline: '2025-01-01T00:00:00Z' };
const swap = { ...recordedSwap, terms: expired, swapId: toSwapSettlementId(expired) };
const allocationInterfaceId = ALLOCATION_INTERFACE_ID.replace('#splice-api-token-allocation-v2', 'deployed');

function allocationEvent(contractId: string, transferLegSides: readonly object[]) {
  const allocation = { authorizer: { owner: partyId }, transferLegSides };
  const viewValue = { settlement: { id: swap.swapId, cid: swap.poolId }, allocation };
  const interfaceViews = [{ interfaceId: allocationInterfaceId, viewStatus: { code: 0 }, viewValue }];
  const createdEvent = { ...snapRecovery.disclosedContract, contractId, interfaceViews };
  return { created: { createdEvent } };
}
const activeInput = allocationEvent('input', [{ side: 'SenderSide' }]);
const recovery = { ...snapRecovery, allocationInterfaceId };

it('reuses the withdrawal command after losing a reply', async () => {
  const { wallet } = connectCip103Wallet([account], activeInput);
  const withdraw = () => approveCip103SwapRecovery(wallet, recovery, swap, 'input', partyId);
  wallet.approveTransaction.mockRejectedValueOnce(new Error('Response lost'));
  await expect(withdraw()).rejects.toThrow('Response lost');
  await withdraw();
  const commands = [createAllocationWithdrawalExercise(allocationInterfaceId, inputAllocation, partyId)];
  const ids = wallet.approveTransaction.mock.calls.map(([tx]) => tx.commandId);
  expect(ids).toEqual([expect.stringMatching(/^withdraw-swap-[0-9a-f]{64}$/), ids[0]]);
  expect(wallet.approveTransaction.mock.calls[1]?.[0]).toMatchObject({ commands, actAs: [partyId] });
});

it.each([
  ['an already returned input', { inputReturned: true }, activeInput],
  [
    'a settled swap',
    {
      settlement: {
        outcome: 'settled' as const,
        amountOut: '1',
        receiptCid: 'receipt',
        stateCid: 'state',
        updateId: 'update',
      },
    },
    activeInput,
  ],
  ['a returned swap', { settlement: { outcome: 'returned' as const } }, activeInput],
  ['a different CID', { inputAllocation: 'other' }, activeInput],
  ['the receipt presented as input', {}, allocationEvent('input', [])],
])('does not approve swap recovery for %s', async (_, change, response) => {
  const { wallet } = connectCip103Wallet([account], response);
  const approval = approveCip103SwapRecovery(wallet, recovery, { ...swap, ...change }, 'input', partyId);
  await expect(approval).rejects.toThrow();
  expect(wallet.approveTransaction).not.toHaveBeenCalled();
});
