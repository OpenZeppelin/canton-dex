// @vitest-environment jsdom
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import {
  approveCip103Swap,
  approveCip103SwapRecovery,
  createCip103Wallet,
  type Cip103Wallet,
} from '@canton-dex/client/wallets';
import {
  createSwapExercise,
  createSwapRecoveryExercise,
  FAUCET_CLAIM_CHOICE,
  findHolding,
  isSameAmount,
  toSwapSettlementId,
  VENUE_DELEGATION_TEMPLATE,
  type Balance,
  type LiquidityWalletCommand,
  type SwapTerms,
} from '@canton-dex/shared';
import { bytesToBase64 } from '@canton-dex/shared/bytes';
import { verifyPreparedSwap, verifyPreparedSwapRecovery } from '@canton-dex/shared/prepared-request';
import type { LedgerApiParams, PrepareExecuteParams } from '@canton-network/core-wallet-dapp-rpc-client';
import { it } from 'vitest';
import {
  approveTrader,
  createWallet,
  expectProblem,
  listActiveContracts,
  loadSeededVenue,
  registerParty,
  requestLedger,
  realm,
  signInAsOperatorService,
  type Session,
} from './stack.js';

const REVOKE_POOL_ACCESS_CHOICE = 'VenueDelegation_RevokePoolAccess';

async function allocateCip103Party(trader: Session, partyHint: string) {
  const { userId } = await trader.client.onboarding.ensureWalletUser();
  const { partyDetails } = await requestLedger<{ partyDetails: { party: string } }>(trader, '/v2/parties', {
    partyIdHint: partyHint,
    identityProviderId: realm,
    userId,
  });
  return partyDetails.party;
}

/** The simulated extension uses the trader's participant for every read and submission. */
async function createTestCip103Wallet(trader: Session, partyId: string) {
  const events = new EventEmitter();
  const provider = {
    on: events.on.bind(events),
    removeListener: events.removeListener.bind(events),
    async request(
      call:
        | { method: 'ledgerApi'; params: LedgerApiParams }
        | { method: 'prepareExecute'; params: PrepareExecuteParams }
        | { method: 'listAccounts' },
    ) {
      switch (call.method) {
        case 'listAccounts':
          return [{ partyId, status: 'allocated', primary: true }];
        case 'ledgerApi':
          return requestLedger(trader, call.params.resource, call.params.body);
        case 'prepareExecute':
          await requestLedger(trader, '/v2/commands/submit-and-wait', call.params);
          return null;
      }
    },
  };
  return createCip103Wallet(
    { kind: 'extension', id: 'e2e', target: provider },
    undefined,
    new AbortController().signal,
  );
}

function createExercise(templateId: string, contractId: string, choice: string, choiceArgument: object) {
  return { ExerciseCommand: { templateId, contractId, choice, choiceArgument } };
}

async function fundCip103Wallet(trader: Session, wallet: Cip103Wallet, baseSymbol: string, quoteSymbol: string) {
  const grant = await trader.client.faucet.prepareWalletGrant({
    amounts: [
      { instrumentId: baseSymbol, amount: '1' },
      { instrumentId: quoteSymbol, amount: '100' },
    ],
  });
  await wallet.approveTransaction({
    commandId: randomUUID(),
    actAs: [grant.partyId],
    synchronizerId: grant.synchronizerId,
    disclosedContracts: [grant.registry],
    commands: [createExercise(grant.grantTemplateId, grant.grantContractId, FAUCET_CLAIM_CHOICE, {})],
  });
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
  await requestLedger(venue, '/v2/commands/submit-and-wait', {
    commandId: randomUUID(),
    actAs: [operatorPartyId],
    readAs: [dvv],
    commands: [
      createExercise(delegation.templateId, delegation.contractId, REVOKE_POOL_ACCESS_CHOICE, {
        configCid: command.configCid,
        accessCid: command.grantContractId,
      }),
    ],
  });
}

function hasRestoredBalance(balances: readonly Balance[], instrumentId: string, amount: string) {
  return balances.some(
    (balance) =>
      balance.instrumentId === instrumentId &&
      isSameAmount(balance.available, amount) &&
      isSameAmount(balance.locked, '0'),
  );
}

const discoveryTimeoutMs = 25_000;
const recoveryTestTimeoutMs = 240_000;
const signingMarginMs = 12_000;
const deadlineMarginMs = 1_000;

function waitForSettlementDeadline(settlementDeadline: string) {
  return wait(Math.max(0, Date.parse(settlementDeadline) - Date.now() + deadlineMarginMs));
}

it.concurrent(
  'discovers both swap allocations after disconnect and returns each leg after access is revoked',
  async ({ expect, onTestFinished }) => {
    const { operator, pool } = await loadSeededVenue();
    const { trader, id, partyHint } = await approveTrader(operator, pool.poolId);
    const partyId = await allocateCip103Party(trader, partyHint);
    const wallet = await createTestCip103Wallet(trader, partyId);
    onTestFinished(() => {
      wallet.dispose();
    });
    const challenge = await trader.client.onboarding.challengeParty(id, { partyId });
    await wallet.approvePing(challenge);
    await trader.client.onboarding.confirmPartyChallenge(id, { preparationId: challenge.preparationId });
    await fundCip103Wallet(trader, wallet, pool.baseSymbol, pool.quoteSymbol);
    const swaps = trader.client.swaps;
    const authorization = await swaps.loadSwapAuthorization(pool.poolId);
    const { command } = authorization;
    const requestId = randomUUID();
    const settlementDeadline = new Date(Date.now() + authorization.minDeadlineMs + signingMarginMs).toISOString();
    const reviewed = {
      poolId: pool.poolId,
      requestId,
      direction: 'BaseToQuote',
      amountIn: '0.25',
      minOut: '1',
      settlementDeadline,
    } as const;
    const otherSession = await trader.signInAgain();
    const disconnected = {
      ...wallet,
      async approveTransaction(transaction: Parameters<Cip103Wallet['approveTransaction']>[0]) {
        // A second session asks to sign while the first wallet still has the prompt open.
        await expectProblem(
          () =>
            approveCip103Swap(wallet, authorization, reviewed, partyId, otherSession.client.swaps.claimSwapDispatch),
          409,
        );
        expect(await otherSession.client.swaps.reconcileSwapRequest(requestId, command.grantContractId)).toEqual({
          requestId,
          outcome: 'pending',
        });
        await wallet.approveTransaction(transaction);
        throw new Error('Disconnected after Canton committed the swap');
      },
    };
    await expect(
      approveCip103Swap(disconnected, authorization, reviewed, partyId, swaps.claimSwapDispatch),
    ).rejects.toThrow('Disconnected after Canton committed');
    // The wallet submits directly to Canton with the same request ID and different terms.
    const terms: SwapTerms = {
      requestId,
      direction: 'QuoteToBase',
      amountIn: '10',
      minOut: '0.00001',
      settlementDeadline,
    };
    const inputHoldingCid = findHolding(
      await wallet.listHoldings(partyId),
      partyId,
      authorization.instruments.quote,
      terms.amountIn,
    );
    if (!inputHoldingCid) throw new Error('The funded wallet has no covering quote holding');
    await wallet.approveTransaction({
      commandId: randomUUID(),
      actAs: [partyId],
      synchronizerId: command.synchronizerId,
      disclosedContracts: command.disclosedContracts,
      commands: [createSwapExercise(command, terms, inputHoldingCid)],
    });
    const listTraderSwaps = async () => (await swaps.listOwnSwapRequests({ search: requestId })).items;
    await expect
      .poll(async () => (await operator.client.swaps.listSwapRequests({ search: requestId })).items, {
        timeout: discoveryTimeoutMs,
      })
      .toMatchObject([
        { swapId: toSwapSettlementId(terms), partyId },
        { swapId: toSwapSettlementId(reviewed), partyId },
      ]);
    const items = await listTraderSwaps();
    expect(new Set(items.flatMap((row) => [row.inputAllocation, row.outputAllocation])).size).toBe(4);
    const [external, managed] = items;
    if (!external || !managed) throw new Error('The trader did not see both pairs');
    await expectProblem(() => swaps.loadSwapRecovery(managed.inputAllocation, 'input'), 409);

    await revokePoolAccess(operator, pool.lpAdmin, command);
    await expectProblem(() => swaps.loadSwapAuthorization(pool.poolId), 403);
    expect(await swaps.reconcileSwapRequest(requestId, command.grantContractId)).toEqual({
      requestId,
      outcome: 'confirmed',
    });
    await waitForSettlementDeadline(settlementDeadline);
    const recovery = await swaps.loadSwapRecovery(managed.inputAllocation, 'input');
    // The wallet withdraws the input directly at the registry, outside the DEX activity screen.
    await wallet.approveTransaction({
      commandId: randomUUID(),
      actAs: [partyId],
      synchronizerId: recovery.synchronizerId,
      disclosedContracts: [recovery.disclosedContract],
      commands: [createSwapRecoveryExercise(recovery.allocationInterfaceId, managed.inputAllocation, partyId)],
    });
    await expect.poll(listTraderSwaps, { timeout: discoveryTimeoutMs }).toMatchObject([
      { inputAllocation: external.inputAllocation, inputReturned: false, outputReleased: false },
      { inputAllocation: managed.inputAllocation, inputReturned: true, outputReleased: false },
    ]);
    const withdrawCip103Allocation = async (request: typeof managed, leg: 'input' | 'output') => {
      const recovery = await swaps.loadSwapRecovery(request.inputAllocation, leg);
      await approveCip103SwapRecovery(wallet, recovery, request, leg, partyId);
    };
    await withdrawCip103Allocation(managed, 'output');
    await withdrawCip103Allocation(external, 'input');
    await withdrawCip103Allocation(external, 'output');
    await expect
      .poll(listTraderSwaps, { timeout: discoveryTimeoutMs })
      .toMatchObject(
        items.map(({ inputAllocation }) => ({ inputAllocation, inputReturned: true, outputReleased: true })),
      );
    const balances = await trader.client.faucet.listBalances();
    expect(balances).toSatisfy((actual: readonly Balance[]) => hasRestoredBalance(actual, pool.baseSymbol, '1'));
    expect(balances).toSatisfy((actual: readonly Balance[]) => hasRestoredBalance(actual, pool.quoteSymbol, '100'));
  },
  recoveryTestTimeoutMs,
);

it.concurrent(
  'locks one pair per signed Snap request and recovers both legs after its grant is revoked',
  async ({ expect }) => {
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
    const terms: SwapTerms = {
      requestId,
      direction: 'QuoteToBase',
      amountIn: '10',
      minOut: '0.00001',
      settlementDeadline: new Date(Date.now() + authorization.minDeadlineMs + signingMarginMs).toISOString(),
    };
    const grantCid = authorization.command.grantContractId;
    const reviewed = { poolId: pool.poolId, grantCid, terms };
    const prepared = await swaps.prepareSnapSwap(requestId, reviewed);
    if (prepared.outcome !== 'prepared') throw new Error('The venue returned no Snap preparation');
    const { hash } = await verifyPreparedSwap(prepared, reviewed, partyId);
    const listTraderSwaps = async () => (await swaps.listOwnSwapRequests({ search: requestId })).items;
    const signature = wallet.sign(bytesToBase64(hash));
    const submitSignedSwap = () => swaps.submitSnapSwap(requestId, grantCid, { signature });
    await Promise.all([submitSignedSwap(), submitSignedSwap()]);
    await expect
      .poll(() => swaps.reconcileSwapRequest(requestId, grantCid), { timeout: discoveryTimeoutMs })
      .toEqual({ requestId, outcome: 'confirmed' });
    const requests = await listTraderSwaps();
    expect(requests).toMatchObject([
      { swapId: toSwapSettlementId(terms), partyId, inputReturned: false, outputReleased: false },
    ]);
    const [request] = requests;
    if (!request) throw new Error('The venue did not discover the signed swap');
    expect(request.inputAllocation).not.toBe(request.outputAllocation);
    await revokePoolAccess(operator, pool.lpAdmin, authorization.command);
    await waitForSettlementDeadline(terms.settlementDeadline);
    for (const leg of ['input', 'output'] as const) {
      const recovery = await swaps.prepareSnapSwapRecovery(request.inputAllocation, leg);
      const { hash } = await verifyPreparedSwapRecovery(recovery, request, leg, partyId);
      await swaps.submitSnapSwapRecovery(recovery, {
        signature: wallet.sign(bytesToBase64(hash)),
      });
      await expect
        .poll(listTraderSwaps, { timeout: discoveryTimeoutMs })
        .toMatchObject([{ inputReturned: true, outputReleased: leg === 'output' }]);
    }
    const balances = await faucet.listBalances();
    expect(balances).toSatisfy((actual: readonly Balance[]) => hasRestoredBalance(actual, pool.quoteSymbol, '100'));
  },
  recoveryTestTimeoutMs,
);
