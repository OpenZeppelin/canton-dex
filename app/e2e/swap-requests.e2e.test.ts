import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { calculateSwapQuote } from '@canton-dex/client';
import { approveCip103Swap, createCip103Wallet, type Cip103Wallet } from '@canton-dex/client/wallets';
import {
  createSwapExercise,
  decimalToUnits,
  FAUCET_CLAIM_CHOICE,
  findHolding,
  isSameAmount,
  type SwapSnapPrepare,
  toSwapSettlementId,
  unitsToDecimal,
  VENUE_DELEGATION_TEMPLATE,
} from '@canton-dex/shared';
import type { Balance, LiquidityWalletCommand, PoolSummary, SwapSnapshot, SwapTerms } from '@canton-dex/shared';
import { bytesToBase64 } from '@canton-dex/shared/bytes';
import { verifyPreparedSwap } from '@canton-dex/shared/prepared-request';
import type { DappLedgerRpc } from '@canton-network/core-provider-dapp';
import type { RequestArgs } from '@canton-network/core-types';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  approveTrader,
  createWallet,
  expectProblem,
  type FundedTrader,
  listActiveContracts,
  realm,
  registerParty,
  registerSnapPoolTrader,
  requestLedger,
  type Session,
  signInAsOperatorService,
  waitUntil,
} from './stack.js';
import { seedTestPool } from './venue.js';

const REVOKE_POOL_ACCESS_CHOICE = 'VenueDelegation_RevokePoolAccess';
const discoveryTimeoutMs = 25_000;
const returnTestTimeoutMs = 240_000;
const signingMarginMs = 12_000;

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
  // The dApp SDK initializes its browser picker even when the extension is already selected.
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('HTMLElement', EventTarget);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return { partyId, wallet: await createCip103Wallet(extension, undefined, new AbortController().signal) };
}

function createExercise(templateId: string, contractId: string, choice: string, choiceArgument: object) {
  return { ExerciseCommand: { templateId, contractId, choice, choiceArgument } };
}

/** A swap of 10 quote tokens to base. */
function quoteToBase(requestId: string, { reportedAtMs, minDeadlineMs }: SwapSnapshot): SwapTerms {
  const settlementDeadline = new Date(reportedAtMs + minDeadlineMs + signingMarginMs).toISOString();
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

function getSwapPayout(terms: SwapTerms, snapshot: SwapSnapshot) {
  const quoted = calculateSwapQuote({ ...terms, toleranceBps: 0 }, snapshot);
  if (quoted.outcome !== 'quoted') throw new Error('Expected a priceable swap against seeded reserves');
  return quoted.amounts.amountOut;
}

async function expectSettledSwap(
  trader: Session,
  operator: Session,
  pool: PoolSummary,
  partyId: string,
  snapshot: SwapSnapshot,
  terms: SwapTerms,
) {
  const { swaps } = trader.client;
  if (!pool.reserves) throw new Error('Expected a seeded pool');
  const amountOut = getSwapPayout(terms, snapshot);
  const swapId = toSwapSettlementId(terms);
  const listOwnSwaps = async () => (await swaps.listOwnSwapRequests({ search: terms.requestId })).items;
  await expect
    .poll(listOwnSwaps, { timeout: discoveryTimeoutMs })
    .toMatchObject([{ swapId, partyId, settlement: { outcome: 'settled', amountOut } }]);
  const [swap] = await listOwnSwaps();
  if (swap?.settlement?.outcome !== 'settled') throw new Error('The swap has no recorded settlement');
  expect(swap.inputAllocation).not.toBe(swap.outputAllocation);
  const { receiptCid, stateCid } = swap.settlement;
  const [current, operatorSwaps, contracts] = await Promise.all([
    swaps.loadSwapSnapshot(pool.poolId),
    operator.client.swaps.listSwapRequests({ search: terms.requestId }),
    listActiveContracts(trader, partyId),
  ]);
  expect(operatorSwaps.items).toMatchObject([{ swapId, settlement: swap.settlement }]);
  expect(current.stateCid).toBe(stateCid);
  expect(stateCid).not.toBe(snapshot.stateCid);
  const receipts = contracts.filter(
    ({ templateId, createArgument }) =>
      templateId.endsWith(':Pool:SwapReceipt') && createArgument.inputAllocation === swap.inputAllocation,
  );
  expect(receipts).toMatchObject([
    {
      contractId: receiptCid,
      createArgument: { outputAllocation: swap.outputAllocation, trader: partyId },
    },
  ]);
  expect(isSameAmount(String(receipts[0]?.createArgument.amountOut), amountOut)).toBe(true);
  const input = decimalToUnits(terms.amountIn);
  const output = decimalToUnits(amountOut);
  const baseToQuote = terms.direction === 'BaseToQuote';
  expect(decimalToUnits(current.baseReserve)).toBe(
    decimalToUnits(snapshot.baseReserve) + (baseToQuote ? input : -output),
  );
  expect(decimalToUnits(current.quoteReserve)).toBe(
    decimalToUnits(snapshot.quoteReserve) + (baseToQuote ? -output : input),
  );
  expect(operatorSwaps.pools.find(({ poolId }) => poolId === pool.poolId)?.reserves?.lpTokenSupply).toBe(
    pool.reserves.lpTokenSupply,
  );
  expect(await trader.client.positions.listPositions()).toEqual([]);
  return amountOut;
}

it(
  'settles a CIP-0103 swap once after disconnect and returns a second pair when access is revoked',
  async (context) => {
    const { expect } = context;
    const poll = <T>(read: () => Promise<T>) => expect.poll(read, { timeout: discoveryTimeoutMs });
    const { operator, pool } = await seedTestPool(context);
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
    const grant = await trader.client.faucet.prepareCip103Grant({ amounts });
    const claim = [createExercise(grant.grantTemplateId, grant.grantContractId, FAUCET_CLAIM_CHOICE, {})];
    await submit({ ...grant, disclosedContracts: [grant.registry] }, claim, [grant.partyId]);
    const otherSwaps = (await trader.signInAgain()).client.swaps;
    const { swaps } = trader.client;
    const authorization = await swaps.loadSwapAuthorization(poolId);
    const { command } = authorization;
    const grantCid = command.grantContractId;
    const snapshot = await swaps.loadSwapSnapshot(poolId);
    const requestId = randomUUID();
    const terms = { ...quoteToBase(requestId, snapshot), minOut: '1' };
    const reviewed = { ...terms, poolId, direction: 'BaseToQuote', amountIn: '0.25' } as const;
    const { settlementDeadline } = terms;
    const disconnected = {
      ...wallet,
      async approveTransaction(transaction: Transaction) {
        // A second session checks the swap while the first wallet still has the prompt open.
        const status = await otherSwaps.reconcileSwapRequest(requestId, { grantCid, settlementDeadline });
        expect(status).toEqual({ requestId, outcome: 'pending' });
        await wallet.approveTransaction(transaction);
        throw new Error('Disconnected after Canton committed the swap');
      },
    };
    await expect(approveCip103Swap(disconnected, authorization, reviewed, partyId)).rejects.toThrow(
      'Disconnected after Canton committed',
    );
    const amountOut = await expectSettledSwap(trader, operator, pool, partyId, snapshot, reviewed);
    // The wallet submits another pair under the same ID. Its minimum prevents the venue from settling it.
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
    await poll(listTraderSwaps).toMatchObject([
      { inputAllocation: external.inputAllocation, settlement: { outcome: 'deferred', reason: 'BelowMinOut' } },
      { inputAllocation: managed.inputAllocation, settlement: { outcome: 'settled', amountOut } },
    ]);
    await expectProblem(() => swaps.loadSwapRecovery(external.inputAllocation, 'input'), 409);

    await revokePoolAccess(operator, pool.lpAdmin, command);
    await expectProblem(() => swaps.loadSwapAuthorization(poolId), 403);
    // A CIP-0103 swap has no venue preparation, so its status needs the signed deadline.
    expect(await swaps.reconcileSwapRequest(requestId, { grantCid, settlementDeadline })).toEqual({
      requestId,
      outcome: 'confirmed',
    });
    const returnTimeoutMs = Math.max(0, Date.parse(terms.settlementDeadline) - Date.now()) + discoveryTimeoutMs;
    await expect.poll(listTraderSwaps, { timeout: returnTimeoutMs }).toMatchObject([
      {
        inputAllocation: external.inputAllocation,
        inputReturned: true,
        outputReleased: true,
        settlement: { outcome: 'returned' },
      },
      { inputAllocation: managed.inputAllocation, settlement: { outcome: 'settled', amountOut } },
    ]);
    // The venue returned both allocations, so neither can be withdrawn again.
    for (const leg of ['input', 'output'] as const)
      await expectProblem(() => swaps.loadSwapRecovery(external.inputAllocation, leg), 409);
    const balances = await trader.client.faucet.listBalances();
    expect(balances).toSatisfy(restored(pool.baseSymbol, '0.75'));
    const quoteBalance = unitsToDecimal(decimalToUnits('100') + decimalToUnits(amountOut));
    expect(balances).toSatisfy(restored(pool.quoteSymbol, quoteBalance));
  },
  returnTestTimeoutMs,
);

async function signSwapSubmission({ client: { swaps }, wallet, partyId }: FundedTrader, reviewed: SwapSnapPrepare) {
  const { requestId } = reviewed.terms;
  const prepared = await swaps.prepareSnapSwap(requestId, reviewed);
  if (prepared.outcome !== 'prepared') throw new Error('The venue returned no Snap preparation');
  const { hash } = await verifyPreparedSwap(prepared, reviewed, partyId);
  const signature = wallet.sign(bytesToBase64(hash));
  return () => swaps.submitSnapSwap(requestId, reviewed.grantCid, { signature });
}

it('settles a signed Snap swap in the other direction once after a repeated submission', async (context) => {
  const { expect } = context;
  const { operator, pool } = await seedTestPool(context);
  const { trader, id } = await approveTrader(operator, pool.poolId);
  const { faucet, swaps } = trader.client;
  const wallet = await createWallet('SECP256K1');
  const { verifiedPartyId: partyId } = await registerParty(trader, id, wallet);
  if (!partyId) throw new Error('The registration confirmed no Snap party');
  const funding = await faucet.prepareSnapClaim({ amounts: [{ instrumentId: pool.quoteSymbol, amount: '100' }] });
  await faucet.submitSnapClaim({ grantId: funding.grantId, signature: wallet.sign(funding.hash) });

  const authorization = await swaps.loadSwapAuthorization(pool.poolId);
  const snapshot = await swaps.loadSwapSnapshot(pool.poolId);
  const requestId = randomUUID();
  const terms = quoteToBase(requestId, snapshot);
  const grantCid = authorization.command.grantContractId;
  const reviewed = { poolId: pool.poolId, grantCid, terms };
  const submitSignedSwap = await signSwapSubmission({ ...trader, wallet, partyId }, reviewed);
  await Promise.all([submitSignedSwap(), submitSignedSwap()]);
  await expect
    .poll(() => swaps.reconcileSwapRequest(requestId, { grantCid }), { timeout: discoveryTimeoutMs })
    .toEqual({ requestId, outcome: 'confirmed' });
  const amountOut = await expectSettledSwap(trader, operator, pool, partyId, snapshot, terms);
  const balances = await faucet.listBalances();
  expect(balances).toSatisfy(restored(pool.quoteSymbol, '90'));
  expect(balances).toSatisfy(restored(pool.baseSymbol, amountOut));
});

it('settles opposite swaps in one attempt, pricing the second against the reserves left by the first', async (context) => {
  const { operator, pool } = await seedTestPool(context);
  const { poolId } = pool;
  const trader = await registerSnapPoolTrader(operator, pool);
  const { swaps } = trader.client;
  const grantCid = (await swaps.loadSwapAuthorization(poolId)).command.grantContractId;
  const snapshot = await swaps.loadSwapSnapshot(poolId);
  const second = quoteToBase(randomUUID(), snapshot);
  const first: SwapTerms = {
    requestId: randomUUID(),
    direction: 'BaseToQuote',
    amountIn: '0.1',
    minOut: '1',
    settlementDeadline: new Date(snapshot.reportedAtMs + snapshot.maxDeadlineMs).toISOString(),
  };
  const [submitFirst, submitSecond] = await Promise.all([
    signSwapSubmission(trader, { poolId, grantCid, terms: first }),
    signSwapSubmission(trader, { poolId, grantCid, terms: second }),
  ]);
  await operator.client.admin.pausePool(poolId);
  await submitFirst();
  await submitSecond();
  const listSwaps = async () => (await swaps.listOwnSwapRequests()).items;
  await expect.poll(listSwaps, { timeout: discoveryTimeoutMs }).toHaveLength(2);
  await operator.client.admin.resumePool(poolId);

  const [firstResult, secondResult] = await waitUntil(async () => {
    const [later, earlier] = await listSwaps();
    if (earlier?.settlement?.outcome !== 'settled' || later?.settlement?.outcome !== 'settled')
      throw new Error('Expected both swaps to settle');
    return [earlier.settlement, later.settlement] as const;
  });
  const firstOut = getSwapPayout(first, snapshot);
  const secondOut = getSwapPayout(second, {
    ...snapshot,
    baseReserve: unitsToDecimal(decimalToUnits(snapshot.baseReserve) + decimalToUnits(first.amountIn)),
    quoteReserve: unitsToDecimal(decimalToUnits(snapshot.quoteReserve) - decimalToUnits(firstOut)),
  });
  expect(isSameAmount(firstResult.amountOut, firstOut)).toBe(true);
  expect(isSameAmount(secondResult.amountOut, secondOut)).toBe(true);
  const current = await swaps.loadSwapSnapshot(poolId);
  expect(current.stateCid).not.toBe(snapshot.stateCid);
  expect(firstResult.updateId).toBeTruthy();
  expect(secondResult.updateId).toBe(firstResult.updateId);
  expect([firstResult.stateCid, secondResult.stateCid]).toEqual([current.stateCid, current.stateCid]);
  const contracts = await listActiveContracts(trader, trader.partyId);
  const receipts = [firstResult, secondResult].map(
    ({ receiptCid }) => contracts.find(({ contractId }) => contractId === receiptCid)?.createArgument,
  );
  expect(receipts).toMatchObject(
    [first, second].map(({ requestId }) => ({ terms: { requestId }, stateCid: snapshot.stateCid })),
  );
});
