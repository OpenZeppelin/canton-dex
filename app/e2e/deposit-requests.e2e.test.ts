import { randomUUID } from 'node:crypto';
import type { LedgerCommonSchemas } from '@canton-network/core-ledger-client-types';
import { createDexClient, type PoolSummary } from '@canton-dex/client';
import { REQUEST_LIQUIDITY_DEPOSIT_CHOICE, type DepositQuote } from '@canton-dex/shared';
import { verifyPreparedDeposit } from '@canton-dex/shared/prepared-deposit';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  approveTrader,
  backendUrl,
  createWallet,
  expectProblem,
  listActiveContracts,
  loadSeededVenue,
  partyPrefix,
  registerParty,
  requestLedger,
  type Session,
} from './stack.js';

const settlementTimeoutMs = 30_000;

let operator: Session;
let pool: PoolSummary;

beforeAll(async () => {
  ({ operator, pool } = await loadSeededVenue());
});

describe('deposit requests', () => {
  it('requires authentication to list requests', async () => {
    const response = await fetch(`${backendUrl}/v1/deposit-requests`);
    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
  });

  it('recovers a lost deposit response and settles the next deposit on the same pool', async () => {
    const { trader, id } = await approveTrader(operator, pool.poolId);
    const { faucet, depositRequests } = trader.client;
    const wallet = await createWallet('ED25519');
    const { verifiedPartyId: partyId } = await registerParty(trader, id, wallet);
    if (!partyId) throw new Error('The registration confirmed no party');

    const { poolId, baseSymbol, quoteSymbol } = pool;
    const assets = [baseSymbol, quoteSymbol].sort();
    const amounts = assets.map((instrumentId) => ({ instrumentId, amount: '20' }));
    const funding = await faucet.prepareClaim({ amounts });
    await faucet.submitClaim({ grantId: funding.grantId, signature: wallet.sign(funding.hash) });

    const signDeposit = async (requestId: string, quote: DepositQuote) => {
      const prepared = await depositRequests.prepareDeposit(requestId, quote);
      if (prepared.outcome !== 'prepared' || prepared.wallet !== 'snap')
        throw new Error('The venue returned no Snap preparation');
      const { hash } = await verifyPreparedDeposit(prepared, quote, partyId);
      return { prepared, signature: wallet.sign(Buffer.from(hash).toString('base64')) };
    };
    const requestId = randomUUID();
    const quote = await depositRequests.quoteDeposit({ poolId, amount: '2', side: 'base', slippageBps: 50 });
    expect(quote).toMatchObject({ baseAmount: '2', quoteAmount: '2', expectedLpAmount: '2', minLpOut: '1.99' });
    const { prepared, signature } = await signDeposit(requestId, quote);
    expect(prepared.command.partyId).toBe(partyId);
    expect(await depositRequests.prepareDeposit(requestId, quote)).toEqual(prepared);

    const { depositRequests: interrupted } = createDexClient({
      baseUrl: backendUrl,
      loadAccessToken: () => trader.accessToken,
      fetchImpl: async (url, options) => {
        const response = await fetch(url, options);
        if (!response.ok) return response;
        await response.body?.cancel();
        throw new Error('Connection closed before the client received the confirmation');
      },
    });
    const { offset: beginOffsetExclusive } = await requestLedger<{ offset: number }>(trader, '/v2/state/ledger-end');
    await expect(interrupted.submitDeposit(requestId, { signature })).rejects.toMatchObject({ kind: 'network' });

    const confirmed = { outcome: 'confirmed', requestId };
    await expect.poll(() => depositRequests.reconcileDeposit(requestId)).toEqual(confirmed);
    await expect(depositRequests.prepareDeposit(requestId, quote)).resolves.toEqual(confirmed);
    await expect(depositRequests.submitDeposit(requestId, { signature })).resolves.toEqual(confirmed);
    const lpInstrumentId = `lp:${partyPrefix}:${baseSymbol}-${quoteSymbol}`;
    const expectSettledBalances = (available: string, mintedLp: string) =>
      expect
        .poll(async () => (await faucet.listBalances()).sort((a, b) => a.instrumentId.localeCompare(b.instrumentId)), {
          timeout: settlementTimeoutMs,
        })
        .toMatchObject(
          [
            ...assets.map((instrumentId) => ({ instrumentId, available, locked: '0' })),
            { instrumentId: lpInstrumentId, available: mintedLp, locked: '0' },
          ].sort((a, b) => a.instrumentId.localeCompare(b.instrumentId)),
        );
    await expectSettledBalances('18', '2');

    const nextRequestId = randomUUID();
    const nextQuote = await depositRequests.quoteDeposit({ ...quote.input, amount: '1' });
    expect(nextQuote.stateCid).not.toBe(quote.stateCid);
    const { signature: nextSignature } = await signDeposit(nextRequestId, nextQuote);
    await depositRequests.submitDeposit(nextRequestId, { signature: nextSignature });
    await expect
      .poll(() => depositRequests.reconcileDeposit(nextRequestId))
      .toEqual({ outcome: 'confirmed', requestId: nextRequestId });
    await expectSettledBalances('17', '3');

    // The trader can still see both lock exercises after their allocations were consumed.
    const { offset: endOffsetInclusive } = await requestLedger<{ offset: number }>(trader, '/v2/state/ledger-end');
    const updates = await requestLedger<LedgerCommonSchemas['JsGetUpdatesResponse'][]>(trader, '/v2/updates', {
      beginOffsetExclusive,
      endOffsetInclusive,
      updateFormat: {
        includeTransactions: {
          transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
          eventFormat: {
            verbose: true,
            filtersByParty: {
              [partyId]: { cumulative: [{ identifierFilter: { WildcardFilter: { value: {} } } }] },
            },
          },
        },
      },
    });
    const events = updates.flatMap(({ update }) =>
      update && 'Transaction' in update ? update.Transaction.value.events : [],
    );
    const locks = events.flatMap((event) =>
      'ExercisedEvent' in event && event.ExercisedEvent.choice === REQUEST_LIQUIDITY_DEPOSIT_CHOICE
        ? [event.ExercisedEvent]
        : [],
    );
    const requestIds = [requestId, nextRequestId];
    expect(locks).toMatchObject(
      requestIds.map((id) => ({
        contractId: prepared.command.grantContractId,
        exerciseResult: {
          trader: partyId,
          terms: { requestId: id },
          baseAllocation: expect.any(String) as string,
          quoteAllocation: expect.any(String) as string,
          lpAllocation: expect.any(String) as string,
        },
      })),
    );
    const receipts = events.flatMap((event) =>
      'CreatedEvent' in event && event.CreatedEvent.templateId.endsWith(':Pool:LiquidityReceipt')
        ? [event.CreatedEvent.createArgument]
        : [],
    );
    expect(receipts).toMatchObject(
      requestIds.map((id) => ({
        requestId: id,
        poolCid: poolId,
        trader: partyId,
        outcome: { tag: 'LiquidityDeposited' },
      })),
    );
    expect(await operator.client.pools.listPools()).toContainEqual(pool);
  });

  it('lets an approved trader record one unsigned request and shows it to the operator', async () => {
    const { trader, id, partyHint } = await approveTrader(operator, pool.poolId);
    const requestId = randomUUID();
    const input = { poolId: pool.poolId, baseAmount: '0.000001', quoteAmount: '12.345678' };
    const record = (terms = input) => trader.client.depositRequests.recordDepositRequest(requestId, terms);
    await expectProblem(() => record(), 403);

    const wallet = await createWallet('ED25519');
    expect((await registerParty(trader, id, wallet)).status).toBe('COMPLETED');
    const partyId = `${partyHint}::${wallet.fingerprint}`;
    const contractsBefore = await listActiveContracts(trader, partyId);
    const traderPools = await trader.client.pools.listPools();
    expect(traderPools.filter(({ hasPoolAccess }) => hasPoolAccess).map(({ poolId }) => poolId)).toEqual([pool.poolId]);
    const ungranted = traderPools.find(({ poolId }) => poolId !== pool.poolId);
    if (!ungranted) throw new Error('The trader cannot see the second demo pool');
    await expectProblem(() => record({ ...input, poolId: ungranted.poolId }), 403);
    await expectProblem(() => operator.client.depositRequests.recordDepositRequest(requestId, input), 403);
    await expectProblem(() => trader.client.depositRequests.listDepositRequests(), 403);
    await expectProblem(() => record({ ...input, baseAmount: '0.0000001' }), 400, 'INVALID_REQUEST');

    const [recorded, retried] = await Promise.all([record(), record()]);
    expect(recorded).toMatchObject({
      ...input,
      requestId,
      traderAccountId: (await trader.client.loadProfile()).accountId,
    });
    expect(retried).toEqual(recorded);
    await expectProblem(() => record({ ...input, baseAmount: '1' }), 409);
    const { items } = await operator.client.depositRequests.listDepositRequests();
    expect(items.filter((request) => request.requestId === requestId)).toEqual([recorded]);
    await expect(operator.client.depositRequests.listDepositRequests({ search: requestId })).resolves.toMatchObject({
      items: [recorded],
      nextCursor: null,
    });
    await expect(operator.client.depositRequests.listDepositRequests({ search: randomUUID() })).resolves.toMatchObject({
      items: [],
      nextCursor: null,
    });
    expect(await listActiveContracts(trader, partyId)).toEqual(contractsBefore);
  });
});
