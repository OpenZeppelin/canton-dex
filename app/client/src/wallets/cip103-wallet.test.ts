import {
  ALLOCATION_INTERFACE_ID,
  createLiquidityExercise,
  createSwapExercise,
  createSwapRecoveryExercise,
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
  snapDeposit,
  snapWithdrawal,
} from '../test-support.js';
import {
  approveCip103Deposit,
  approveCip103Swap,
  approveCip103SwapRecovery,
  approveCip103Withdrawal,
  createLedgerReader,
} from './cip103-wallet.js';

const { command, quote, requestId } = cip103Deposit;
const { partyId, grantContractId: contractId, grantTemplateId: templateId } = command;
const account = { partyId, primary: true, disabled: false };
const grant = { contractId, templateId, createArgument: { poolCid: quote.input.poolId, trader: partyId } };
const holding = (holdingId: string, id: string, amount: string, lock: object | null = null) => {
  const viewValue = {
    account: { owner: partyId, provider: null, id: '' },
    instrumentId: { admin: 'issuer', id },
    amount,
    lock,
  };
  const createdEvent = { contractId: holdingId, interfaceViews: [{ viewValue }] };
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

it('checks its own grant and holdings on the participant and approves only the reviewed terms', async () => {
  const { wallet, ledgerApi, onBeforeApproval } = connectCip103Wallet();
  const unreviewed = {
    ...command,
    commandId: 'other',
    choiceArgument: { terms: { minLpOut: '1' }, lpAllocationArgs: { meta: 'extra' } },
  };
  await approveCip103Deposit(wallet, { ...cip103Deposit, command: unreviewed }, quote, partyId, onBeforeApproval);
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
  expect(wallet.approveTransaction).toHaveBeenCalledExactlyOnceWith({
    commandId: requestId,
    actAs: [partyId],
    synchronizerId: 'sync',
    disclosedContracts: command.disclosedContracts,
    commands: [
      createLiquidityExercise(command, REQUEST_LIQUIDITY_DEPOSIT_CHOICE, toDepositTerms(requestId, quote), holdings),
    ],
  });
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
  const approval = approveCip103Deposit(wallet, { ...cip103Deposit, ...changes }, quote, partyId, onBeforeApproval);
  await expect(approval).rejects.toThrow();
  expect(onBeforeApproval).not.toHaveBeenCalled();
  expect(wallet.approveTransaction).not.toHaveBeenCalled();
});

const createLpHolding = (holdingId: string, amount: string) => {
  const entry = holding(holdingId, 'lp:pool', amount);
  const { viewValue } = entry.contractEntry.JsActiveContract.createdEvent.interfaceViews[0] ?? {};
  if (viewValue) viewValue.instrumentId = { admin: 'dvv', id: 'lp:pool' };
  return entry;
};

it('approves the reviewed withdrawal with one LP holding that covers the amount', async () => {
  const { wallet, onBeforeApproval } = connectCip103Wallet([account], activeGrant, [
    createLpHolding('small', '1'),
    createLpHolding('lp', '2'),
  ]);
  await approveCip103Withdrawal(wallet, cip103Withdrawal, cip103Withdrawal.quote, partyId, onBeforeApproval);
  const terms = toWithdrawalTerms(requestId, cip103Withdrawal.quote);
  const exercise = createLiquidityExercise(command, REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE, terms, { lpHoldingCid: 'lp' });
  expect(onBeforeApproval).toHaveBeenCalledBefore(wallet.approveTransaction);
  expect(wallet.approveTransaction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ commands: [exercise] }));
});

it.each([
  ['a Snap preparation', snapWithdrawal, [createLpHolding('lp', '2')]],
  ['no LP holding that covers the amount', cip103Withdrawal, [createLpHolding('small', '1')]],
  ['a different minimum', { ...cip103Withdrawal, quote: { ...cip103Withdrawal.quote, minBaseOut: '9' } }, []],
])('skips the withdrawal approval prompt for %s', async (_, preparation, holdings) => {
  const { wallet, onBeforeApproval } = connectCip103Wallet([account], activeGrant, holdings);
  const approval = approveCip103Withdrawal(wallet, preparation, cip103Withdrawal.quote, partyId, onBeforeApproval);
  await expect(approval).rejects.toThrow();
  expect(onBeforeApproval).not.toHaveBeenCalled();
  expect(wallet.approveTransaction).not.toHaveBeenCalled();
});

const authorization = {
  wallet: 'cip103' as const,
  poolId: quote.input.poolId,
  command,
  instruments: cip103Deposit.instruments,
  minDeadlineMs: 120_000,
  maxDeadlineMs: 600_000,
};
const reviewSwap = (direction: 'BaseToQuote' | 'QuoteToBase' = 'BaseToQuote') => {
  const settlementDeadline = new Date(Date.now() + 300_000).toISOString();
  return { poolId: authorization.poolId, requestId, direction, amountIn: '10', minOut: '14.5', settlementDeadline };
};
const claimed = () => vi.fn().mockResolvedValue({ requestId });
const reasons = ['Response lost', 'User rejected the request'];

it.each([
  ['BaseToQuote', 'base'],
  ['QuoteToBase', 'quote'],
] as const)('locks only the selected input holding for %s with the locally reviewed terms', async (direction, cid) => {
  const { wallet, onBeforeApproval } = connectCip103Wallet();
  const claim = claimed();
  const { poolId, ...terms } = reviewSwap(direction);
  const altered = { ...authorization, terms: { ...terms, minOut: '0' } };
  await approveCip103Swap(wallet, altered, { poolId, ...terms }, partyId, claim, onBeforeApproval);
  const { settlementDeadline } = terms;
  expect(claim).toHaveBeenCalledExactlyOnceWith(requestId, { poolId, grantCid: contractId, settlementDeadline });
  expect(claim).toHaveBeenCalledBefore(onBeforeApproval);
  expect(onBeforeApproval).toHaveBeenCalledBefore(wallet.approveTransaction);
  const { synchronizerId, disclosedContracts } = command;
  const commands = [createSwapExercise(command, terms, cid)];
  const transaction = { commandId: requestId, actAs: [partyId], synchronizerId, disclosedContracts, commands };
  expect(wallet.approveTransaction).toHaveBeenCalledExactlyOnceWith(transaction);
});

it.each([
  ['insufficient spendable balance', {}, [lockedBase]],
  ['a different pool', { poolId: 'another-pool' }, funded],
  ['a deadline outside the registry limit', { maxDeadlineMs: 120_000 }, funded],
  ['too little time to sign', { minDeadlineMs: 400_000 }, funded],
])('does not claim a swap dispatch or prompt the wallet for %s', async (_, changes, holdings) => {
  const { wallet } = connectCip103Wallet([account], activeGrant, holdings);
  const claim = vi.fn();
  const approval = approveCip103Swap(wallet, { ...authorization, ...changes }, reviewSwap(), partyId, claim);
  await expect(approval).rejects.toThrow();
  expect(claim).not.toHaveBeenCalled();
  expect(wallet.approveTransaction).not.toHaveBeenCalled();
});

it.each(reasons)('propagates "%s" and does not ask the wallet again for the same swap ID', async (reason) => {
  const { wallet } = connectCip103Wallet();
  const claim = vi.fn().mockResolvedValueOnce({ requestId }).mockRejectedValue(new Error('Already claimed'));
  wallet.approveTransaction.mockRejectedValue(new Error(reason));
  const reviewed = reviewSwap();
  const approve = () => approveCip103Swap(wallet, authorization, reviewed, partyId, claim);
  await expect(approve()).rejects.toThrow(reason);
  await expect(approve()).rejects.toThrow('Already claimed');
  expect(wallet.approveTransaction).toHaveBeenCalledOnce();
});

it('requires a fresh review when the deadline becomes too close during dispatch registration', async () => {
  const { wallet } = connectCip103Wallet();
  const reviewed = reviewSwap();
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  const claim = vi.fn().mockImplementation(() => {
    clock.mockReturnValue(Date.parse(reviewed.settlementDeadline) - authorization.minDeadlineMs + 1);
    return Promise.resolve({ requestId });
  });
  const approval = approveCip103Swap(wallet, authorization, reviewed, partyId, claim);
  await expect(approval).rejects.toThrow('Review the swap again');
  expect(claim).toHaveBeenCalledOnce();
  expect(wallet.approveTransaction).not.toHaveBeenCalled();
});

it('approves a swap on the venue clock when the browser clock is ahead and forwards a late rejection', async () => {
  const { wallet } = connectCip103Wallet();
  const [nowMs, reviewed, claim, lateFailure] = [Date.now(), reviewSwap(), claimed(), vi.fn()];
  using clock = vi.spyOn(Date, 'now');
  clock.mockReturnValue(Date.parse(reviewed.settlementDeadline) + 1);
  await approveCip103Swap(wallet, authorization, reviewed, partyId, claim, undefined, lateFailure, () => nowMs);
  expect(claim).toHaveBeenCalledOnce();
  expect(wallet.approveTransaction).toHaveBeenCalledOnce();
  const reason = new Error('User rejected the swap');
  wallet.approveTransaction.mock.calls[0]?.[1]?.(reason);
  expect(lateFailure).toHaveBeenCalledExactlyOnceWith(reason);
});

const expired = { ...recordedSwap.terms, settlementDeadline: '2025-01-01T00:00:00Z' };
const swap = { ...recordedSwap, terms: expired, swapId: toSwapSettlementId(expired) };
const allocationInterfaceId = ALLOCATION_INTERFACE_ID.replace('#splice-api-token-allocation-v2', 'deployed');
const recoveryFor = (leg: 'input' | 'output') => ({
  inputAllocation: swap.inputAllocation,
  leg,
  reportedAtMs: Date.parse('2025-01-01T00:01:00Z'),
  allocationInterfaceId,
  synchronizerId: 'sync',
  disclosedContract: { templateId: 'pkg:Token:Allocation', contractId: leg, createdEventBlob: 'blob' },
});
function allocationEvent(contractId: string, transferLegSides: readonly object[]) {
  const allocation = { authorizer: { owner: partyId }, transferLegSides };
  const viewValue = { settlement: { id: swap.swapId, cid: swap.poolId }, allocation };
  const view = (interfaceId: string, value: object) => ({ interfaceId, viewStatus: { code: 0 }, viewValue: value });
  const interfaceViews = [view('other', {}), view(allocationInterfaceId, viewValue)];
  return { created: { createdEvent: { contractId, templateId: 'pkg:Token:Allocation', interfaceViews } } };
}
const activeInput = allocationEvent('input', [{ side: 'SenderSide' }]);

it.each([
  ['input', { outputReleased: true }, [{ side: 'SenderSide' }]],
  ['output', { inputReturned: true }, []],
] as const)('withdraws only the outstanding %s allocation once the other is out', async (leg, done, sides) => {
  const { wallet, ledgerApi } = connectCip103Wallet([account], allocationEvent(leg, sides));
  const recovery = recoveryFor(leg);
  await approveCip103SwapRecovery(wallet, recovery, { ...swap, ...done }, leg, partyId);
  expect(ledgerApi.mock.calls).toMatchObject([[{ body: { contractId: leg } }]]);
  const commands = [createSwapRecoveryExercise(allocationInterfaceId, leg, partyId)];
  const disclosedContracts = [recovery.disclosedContract];
  const transaction = { actAs: [partyId], synchronizerId: 'sync', disclosedContracts, commands };
  expect(wallet.approveTransaction.mock.calls).toMatchObject([[transaction, undefined]]);
});

it.each(reasons)('reuses the recovery command ID after %s and forwards a late failure', async (reason) => {
  using clock = vi.spyOn(Date, 'now');
  clock.mockReturnValue(Date.parse('2024-12-31T23:59:00Z'));
  const { wallet } = connectCip103Wallet([account], activeInput);
  const onLateFailure = vi.fn();
  wallet.approveTransaction.mockRejectedValueOnce(new Error(reason));
  const withdraw = () => approveCip103SwapRecovery(wallet, recoveryFor('input'), swap, 'input', partyId, onLateFailure);
  await expect(withdraw()).rejects.toThrow(reason);
  await withdraw();
  const ids = wallet.approveTransaction.mock.calls.map(([{ commandId }]) => commandId);
  expect(ids).toEqual([expect.stringMatching(/^withdraw-swap-[0-9a-f]{64}$/), ids[0]]);
  const late = new Error(reason);
  wallet.approveTransaction.mock.calls[1]?.[1]?.(late);
  expect(onLateFailure).toHaveBeenCalledExactlyOnceWith(late);
});

it.each([
  ['altered terms', { terms: { ...expired, amountIn: '11' } }, activeInput],
  ['a different party', { partyId: 'other' }, activeInput],
  ['an already returned input', { inputReturned: true }, activeInput],
  ['a different CID', { inputAllocation: 'other' }, activeInput],
  ['the receipt presented as input', {}, allocationEvent('input', [])],
  ['an archived allocation', {}, { archived: {} }],
])('does not approve swap recovery for %s', async (_, change, response) => {
  const { wallet } = connectCip103Wallet([account], response);
  const approval = approveCip103SwapRecovery(wallet, recoveryFor('input'), { ...swap, ...change }, 'input', partyId);
  await expect(approval).rejects.toThrow();
  expect(wallet.approveTransaction).not.toHaveBeenCalled();
});
