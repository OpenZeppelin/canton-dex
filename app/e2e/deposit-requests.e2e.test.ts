import { randomUUID } from 'node:crypto';
import { createDexClient, type PoolSummary } from '@canton-dex/client';
import { verifyPreparedDeposit } from '@canton-dex/shared/prepared-deposit';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  approveTrader,
  backendUrl,
  createWallet,
  expectProblem,
  listActiveContracts,
  loadSeededVenue,
  registerParty,
  type Session,
} from './stack.js';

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

  it('locks both deposit budgets once when the response to the signed request is lost', async () => {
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

    const requestId = randomUUID();
    const quote = await depositRequests.quoteDeposit({ poolId, amount: '2', side: 'base', slippageBps: 50 });
    expect(quote).toMatchObject({ baseAmount: '2', quoteAmount: '2', expectedLpAmount: '2', minLpOut: '1.99' });
    const prepared = await depositRequests.prepareDeposit(requestId, quote);
    if (prepared.outcome !== 'prepared' || prepared.wallet !== 'snap')
      throw new Error('The venue returned no Snap preparation');
    expect(prepared.command.partyId).toBe(partyId);
    expect(await depositRequests.prepareDeposit(requestId, quote)).toEqual(prepared);

    const { hash: verifiedHash } = await verifyPreparedDeposit(prepared, quote, partyId);
    const signature = wallet.sign(Buffer.from(verifiedHash).toString('base64'));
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
    await expect(interrupted.submitDeposit(requestId, { signature })).rejects.toMatchObject({ kind: 'network' });

    const confirmed = { outcome: 'confirmed', requestId };
    await expect.poll(() => depositRequests.reconcileDeposit(requestId)).toEqual(confirmed);
    await expect(depositRequests.prepareDeposit(requestId, quote)).resolves.toEqual(confirmed);
    await expect(depositRequests.submitDeposit(requestId, { signature })).resolves.toEqual(confirmed);
    const balances = await faucet.listBalances();
    expect(balances.toSorted((a, b) => a.instrumentId.localeCompare(b.instrumentId))).toMatchObject(
      assets.map((instrumentId) => ({ instrumentId, available: '18', locked: '2' })),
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
