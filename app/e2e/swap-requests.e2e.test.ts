// @vitest-environment jsdom
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { approveCip103Swap, approveCip103SwapRecovery, createCip103Wallet } from '@canton-dex/client/wallets';
import type { Cip103Wallet } from '@canton-dex/client/wallets';
import {
  createSwapExercise,
  createSwapRecoveryExercise,
  FAUCET_CLAIM_CHOICE,
  findHolding,
  isSameAmount,
  toSwapSettlementId,
  VENUE_DELEGATION_TEMPLATE,
} from '@canton-dex/shared';
import type { Balance, LiquidityWalletCommand, SwapTerms } from '@canton-dex/shared';
import { bytesToBase64 } from '@canton-dex/shared/bytes';
import { verifyPreparedSwap, verifyPreparedSwapRecovery } from '@canton-dex/shared/prepared-request';
import type { DappLedgerRpc } from '@canton-network/core-provider-dapp';
import type { RequestArgs } from '@canton-network/core-types';
import { it } from 'vitest';
import {
  approveTrader,
  createWallet,
  expectProblem,
  listActiveContracts,
  loadSeededVenue,
  realm,
  registerParty,
  requestLedger,
  type Session,
  signInAsOperatorService,
} from './stack.js';

const REVOKE_POOL_ACCESS_CHOICE = 'VenueDelegation_RevokePoolAccess';
const discoveryTimeoutMs = 25_000;
const recoveryTestTimeoutMs = 240_000;
const signingMarginMs = 12_000;
const deadlineMarginMs = 1_000;

type Transaction = Parameters<Cip103Wallet['approveTransaction']>[0];
type Disclosure = Required<Pick<Transaction, 'synchronizerId' | 'disclosedContracts'>>;
type Commands = Transaction['commands'];

/** Creates the trader's own party and a simulated extension that uses the trader's participant for every call. */
async function connectCip103Wallet(trader: Session, partyIdHint: string) {
  const { userId } = await trader.client.onboarding.ensureWalletUser();
  const body = { partyIdHint, identityProviderId: realm, userId };
  const { partyDetails } = await requestLedger<{ partyDetails: { party: string } }>(trader, '/v2/parties', body);
  const partyId = partyDetails.party;
  function request<M extends keyof DappLedgerRpc>(
    call: RequestArgs<DappLedgerRpc, M>,
  ): Promise<DappLedgerRpc[M]['result']>;
  async function request(call: RequestArgs<DappLedgerRpc, keyof DappLedgerRpc>) {
    if (call.method === 'listAccounts') return [{ partyId, status: 'allocated', primary: true }];
    if (call.method === 'ledgerApi') return requestLedger(trader, call.params.resource, call.params.body);
    if (call.method !== 'prepareExecute') throw new Error(`Unexpected wallet method: ${call.method}`);
    await requestLedger(trader, '/v2/commands/submit-and-wait', call.params);
    return null;
  }
  const provider = Object.assign(new EventEmitter(), { request });
  const extension = { kind: 'extension', id: 'e2e', target: provider } as const;
  return { partyId, wallet: await createCip103Wallet(extension, undefined, new AbortController().signal) };
}

function createExercise(templateId: string, contractId: string, choice: string, choiceArgument: object) {
  return { ExerciseCommand: { templateId, contractId, choice, choiceArgument } };
}

/** Terms that a wallet signs outside the DEX review: 10 quote tokens for any base amount. */
function quoteToBase(requestId: string, minDeadlineMs: number): SwapTerms {
  const settlementDeadline = new Date(Date.now() + minDeadlineMs + signingMarginMs).toISOString();
  return { requestId, direction: 'QuoteToBase', amountIn: '10', minOut: '0.00001', settlementDeadline };
}

async function revokePoolAccess(operator: Session, dvv: string, command: LiquidityWalletCommand) {
  const venue = await signInAsOperatorService();
  const { partyId: operatorPartyId } = await operator.client.loadProfile();
  if (!operatorPartyId) throw new Error('No verified venue operator');
  const delegation = (await listActiveContracts(venue, operatorPartyId)).find(
    (event) =>
      event.templateId.endsWith(`:${VENUE_DELEGATION_TEMPLATE}`) &&
      event.createArgument.venueOperator === operatorPartyId &&
      event.createArgument.dvv === dvv,
  );
  if (!delegation) throw new Error('No active venue delegation');
  const access = { configCid: command.configCid, accessCid: command.grantContractId };
  const commands = [createExercise(delegation.templateId, delegation.contractId, REVOKE_POOL_ACCESS_CHOICE, access)];
  const body = { commandId: randomUUID(), actAs: [operatorPartyId], readAs: [dvv], commands };
  await requestLedger(venue, '/v2/commands/submit-and-wait', body);
}

const restored = (symbol: string, amount: string) => (balances: readonly Balance[]) =>
  balances.some(
    (row) => row.instrumentId === symbol && isSameAmount(row.available, amount) && isSameAmount(row.locked, '0'),
  );

const waitForDeadline = ({ settlementDeadline }: SwapTerms) =>
  wait(Math.max(0, Date.parse(settlementDeadline) - Date.now() + deadlineMarginMs));

it.concurrent(
  'discovers both swap allocations after disconnect and returns each leg after access is revoked',
  async ({ expect, onTestFinished }) => {
    const poll = <T>(read: () => Promise<T>) => expect.poll(read, { timeout: discoveryTimeoutMs });
    const { operator, pool } = await loadSeededVenue();
    const { poolId } = pool;
    const { trader, id, partyHint } = await approveTrader(operator, poolId);
    const { partyId, wallet } = await connectCip103Wallet(trader, partyHint);
    onTestFinished(() => {
      wallet.dispose();
    });
    const challenge = await trader.client.onboarding.challengeParty(id, { partyId });
    await wallet.approvePing(challenge);
    await trader.client.onboarding.confirmPartyChallenge(id, { preparationId: challenge.preparationId });
    const submit = ({ synchronizerId, disclosedContracts }: Disclosure, commands: Commands, actAs = [partyId]) =>
      wallet.approveTransaction({ commandId: randomUUID(), actAs, synchronizerId, disclosedContracts, commands });
    const funded = { [pool.baseSymbol]: '1', [pool.quoteSymbol]: '100' };
    const amounts = Object.entries(funded).map(([instrumentId, amount]) => ({ instrumentId, amount }));
    const grant = await trader.client.faucet.prepareWalletGrant({ amounts });
    const claim = [createExercise(grant.grantTemplateId, grant.grantContractId, FAUCET_CLAIM_CHOICE, {})];
    await submit({ ...grant, disclosedContracts: [grant.registry] }, claim, [grant.partyId]);
    const otherSwaps = (await trader.signInAgain()).client.swaps;
    const { swaps } = trader.client;
    const authorization = await swaps.loadSwapAuthorization(poolId);
    const { command } = authorization;
    const grantCid = command.grantContractId;
    const requestId = randomUUID();
    const terms = quoteToBase(requestId, authorization.minDeadlineMs);
    const reviewed = { ...terms, poolId, direction: 'BaseToQuote', amountIn: '0.25', minOut: '1' } as const;
    const approve = (target: Cip103Wallet, claimDispatch: typeof swaps.claimSwapDispatch) =>
      approveCip103Swap(target, authorization, reviewed, partyId, claimDispatch);
    const disconnected = {
      ...wallet,
      async approveTransaction(transaction: Transaction) {
        // A second session asks to sign while the first wallet still has the prompt open.
        await expectProblem(() => approve(wallet, otherSwaps.claimSwapDispatch), 409);
        expect(await otherSwaps.reconcileSwapRequest(requestId, grantCid)).toEqual({ requestId, outcome: 'pending' });
        await wallet.approveTransaction(transaction);
        throw new Error('Disconnected after Canton committed the swap');
      },
    };
    await expect(approve(disconnected, swaps.claimSwapDispatch)).rejects.toThrow('Disconnected after Canton committed');
    // The wallet submits directly to Canton with the same request ID and different terms.
    const holdings = await wallet.listHoldings(partyId);
    const inputHoldingCid = findHolding(holdings, partyId, authorization.instruments.quote, terms.amountIn);
    if (!inputHoldingCid) throw new Error('The funded wallet has no covering quote holding');
    await submit(command, [createSwapExercise(command, terms, inputHoldingCid)]);
    const listTraderSwaps = async () => (await swaps.listOwnSwapRequests({ search: requestId })).items;
    const listOperatorSwaps = async () => (await operator.client.swaps.listSwapRequests({ search: requestId })).items;
    await poll(listOperatorSwaps).toMatchObject([
      { swapId: toSwapSettlementId(terms), partyId },
      { swapId: toSwapSettlementId(reviewed), partyId },
    ]);
    const items = await listTraderSwaps();
    expect(new Set(items.flatMap((row) => [row.inputAllocation, row.outputAllocation])).size).toBe(4);
    const [external, managed] = items;
    if (!external || !managed) throw new Error('The trader did not see both pairs');
    await expectProblem(() => swaps.loadSwapRecovery(managed.inputAllocation, 'input'), 409);

    await revokePoolAccess(operator, pool.lpAdmin, command);
    await expectProblem(() => swaps.loadSwapAuthorization(poolId), 403);
    expect(await swaps.reconcileSwapRequest(requestId, grantCid)).toEqual({ requestId, outcome: 'confirmed' });
    await waitForDeadline(terms);
    const recovery = await swaps.loadSwapRecovery(managed.inputAllocation, 'input');
    // The wallet withdraws the input directly at the registry, outside the DEX activity screen.
    const withdrawal = createSwapRecoveryExercise(recovery.allocationInterfaceId, managed.inputAllocation, partyId);
    await submit({ ...recovery, disclosedContracts: [recovery.disclosedContract] }, [withdrawal]);
    await poll(listTraderSwaps).toMatchObject([
      { inputAllocation: external.inputAllocation, inputReturned: false, outputReleased: false },
      { inputAllocation: managed.inputAllocation, inputReturned: true, outputReleased: false },
    ]);
    const withdraw = async (request: typeof managed, leg: 'input' | 'output') => {
      const recovery = await swaps.loadSwapRecovery(request.inputAllocation, leg);
      await approveCip103SwapRecovery(wallet, recovery, request, leg, partyId);
    };
    await withdraw(managed, 'output');
    await withdraw(external, 'input');
    await withdraw(external, 'output');
    await poll(listTraderSwaps).toMatchObject(
      items.map(({ inputAllocation }) => ({ inputAllocation, inputReturned: true, outputReleased: true })),
    );
    const balances = await trader.client.faucet.listBalances();
    for (const [symbol, amount] of Object.entries(funded)) expect(balances).toSatisfy(restored(symbol, amount));
  },
  recoveryTestTimeoutMs,
);

it.concurrent(
  'locks one pair per signed Snap request and recovers both legs after its grant is revoked',
  async ({ expect }) => {
    const poll = <T>(read: () => Promise<T>) => expect.poll(read, { timeout: discoveryTimeoutMs });
    const { operator, pool } = await loadSeededVenue();
    const { trader, id } = await approveTrader(operator, pool.poolId);
    const { faucet, swaps } = trader.client;
    const wallet = await createWallet('SECP256K1');
    const { verifiedPartyId: partyId } = await registerParty(trader, id, wallet);
    if (!partyId) throw new Error('The registration confirmed no Snap party');
    const funding = await faucet.prepareClaim({ amounts: [{ instrumentId: pool.quoteSymbol, amount: '100' }] });
    await faucet.submitClaim({ grantId: funding.grantId, signature: wallet.sign(funding.hash) });

    const authorization = await swaps.loadSwapAuthorization(pool.poolId);
    const requestId = randomUUID();
    const terms = quoteToBase(requestId, authorization.minDeadlineMs);
    const grantCid = authorization.command.grantContractId;
    const reviewed = { poolId: pool.poolId, grantCid, terms };
    const prepared = await swaps.prepareSnapSwap(requestId, reviewed);
    if (prepared.outcome !== 'prepared') throw new Error('The venue returned no Snap preparation');
    const { hash } = await verifyPreparedSwap(prepared, reviewed, partyId);
    const listTraderSwaps = async () => (await swaps.listOwnSwapRequests({ search: requestId })).items;
    const signature = wallet.sign(bytesToBase64(hash));
    const submitSignedSwap = () => swaps.submitSnapSwap(requestId, grantCid, { signature });
    await Promise.all([submitSignedSwap(), submitSignedSwap()]);
    await poll(() => swaps.reconcileSwapRequest(requestId, grantCid)).toEqual({ requestId, outcome: 'confirmed' });
    const requests = await listTraderSwaps();
    expect(requests).toMatchObject([
      { swapId: toSwapSettlementId(terms), partyId, inputReturned: false, outputReleased: false },
    ]);
    const [request] = requests;
    if (!request) throw new Error('The venue did not discover the signed swap');
    expect(request.inputAllocation).not.toBe(request.outputAllocation);
    await revokePoolAccess(operator, pool.lpAdmin, authorization.command);
    await waitForDeadline(terms);
    for (const leg of ['input', 'output'] as const) {
      const recovery = await swaps.prepareSwapRecovery(request.inputAllocation, leg);
      const { hash } = await verifyPreparedSwapRecovery(recovery, request, leg, partyId);
      await swaps.submitSwapRecovery(recovery, { signature: wallet.sign(bytesToBase64(hash)) });
      await poll(listTraderSwaps).toMatchObject([{ inputReturned: true, outputReleased: leg === 'output' }]);
    }
    expect(await faucet.listBalances()).toSatisfy(restored(pool.quoteSymbol, '100'));
  },
  recoveryTestTimeoutMs,
);
