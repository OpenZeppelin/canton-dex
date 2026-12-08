import {
  createLiquidityExercise,
  HOLDING_INTERFACE_ID,
  REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
  toDepositTerms,
} from '@canton-dex/shared';
import { expect, it, vi } from 'vitest';
import { cip103Deposit, createFakeCip103Wallet, snapDeposit } from '../test-support.js';
import { approveCip103Deposit, createLedgerReader } from './cip103-wallet.js';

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
