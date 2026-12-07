import { createDepositExercise, toDepositTerms } from '@canton-dex/shared';
import { expect, it, vi } from 'vitest';
import { cip103Deposit, createFakeCip103Wallet, snapDeposit } from '../test-support.js';
import { approveCip103Deposit, createContractLoader } from './cip103-wallet.js';

const { command, quote, requestId } = cip103Deposit;
const { partyId, grantContractId: contractId, grantTemplateId: templateId } = command;
const account = { partyId, primary: true, disabled: false };
const grant = { contractId, templateId, createArgument: { poolCid: quote.input.poolId, trader: partyId } };

const activeGrant = { created: { createdEvent: grant } };
function connectCip103Wallet(accounts = [account], response: unknown = activeGrant) {
  const ledgerApi = vi.fn().mockResolvedValue(response);
  const wallet = createFakeCip103Wallet({
    loadContract: createContractLoader(new AbortController().signal, ledgerApi),
  });
  wallet.listAccounts.mockResolvedValue(accounts);
  return { wallet, ledgerApi, onBeforeApproval: vi.fn() };
}

it('checks its own grant on the participant and approves only the reviewed terms', async () => {
  const { wallet, ledgerApi, onBeforeApproval } = connectCip103Wallet();
  const unreviewed = {
    ...command,
    commandId: 'other',
    choiceArgument: { terms: { minLpOut: '1' }, lpAllocationArgs: { meta: 'extra' } },
  };
  await approveCip103Deposit(wallet, { ...cip103Deposit, command: unreviewed }, quote, partyId, onBeforeApproval);
  const filtersByParty = { [partyId]: { cumulative: [{ identifierFilter: { WildcardFilter: { value: {} } } }] } };
  expect(ledgerApi).toHaveBeenCalledExactlyOnceWith({
    requestMethod: 'post',
    resource: '/v2/events/events-by-contract-id',
    body: { contractId, eventFormat: { verbose: true, filtersByParty } },
  });
  expect(onBeforeApproval).toHaveBeenCalledBefore(wallet.approveTransaction);
  expect(wallet.approveTransaction).toHaveBeenCalledExactlyOnceWith({
    commandId: requestId,
    actAs: [partyId],
    synchronizerId: 'sync',
    disclosedContracts: command.disclosedContracts,
    commands: [createDepositExercise(command, toDepositTerms(requestId, quote))],
  });
});

const otherPool = { ...grant, createArgument: { poolCid: 'other', trader: partyId } };
type RefusedDeposit = [string, Partial<typeof cip103Deposit> | typeof snapDeposit, (typeof account)[]?, unknown?];

it.each<RefusedDeposit>([
  ['a Snap preparation', snapDeposit],
  ['another minimum', { quote: { ...quote, minLpOut: '1' } }],
  ['a different state', { quote: { ...quote, stateCid: 'older-state' } }],
  ['the same holding twice', { command: { ...command, quoteHoldingCid: command.baseHoldingCid } }],
  ['an absent disclosure', { command: { ...command, disclosedContracts: [] } }],
  ['another wallet account', {}, []],
  ['a disabled account', {}, [{ ...account, disabled: true }]],
  ['a non-primary Gateway account', {}, [{ ...account, primary: false }]],
  ['an archived grant', {}, [account], { ...activeGrant, archived: {} }],
  ['a grant for another pool', {}, [account], { created: { createdEvent: otherPool } }],
])('skips the approval prompt for %s', async (_, changes, accounts, response) => {
  const { wallet, onBeforeApproval } = connectCip103Wallet(accounts, response);
  const approval = approveCip103Deposit(wallet, { ...cip103Deposit, ...changes }, quote, partyId, onBeforeApproval);
  await expect(approval).rejects.toThrow();
  expect(onBeforeApproval).not.toHaveBeenCalled();
  expect(wallet.approveTransaction).not.toHaveBeenCalled();
});
