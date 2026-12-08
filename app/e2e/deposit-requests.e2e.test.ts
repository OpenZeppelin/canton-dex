import { randomUUID } from 'node:crypto';
import { createDexClient, type PoolSummary } from '@canton-dex/client';
import { verifyPreparedDeposit } from '@canton-dex/shared/prepared-request';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  approveTrader,
  backendUrl,
  createWallet,
  expectProblem,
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

  it('locks both deposit budgets once when the response to the signed request is lost and shows the operator the locked request', async () => {
    const { trader, id } = await approveTrader(operator, pool.poolId);
    const { faucet, depositRequests } = trader.client;
    const wallet = await createWallet('ED25519');
    const { verifiedPartyId: partyId } = await registerParty(trader, id, wallet);
    if (!partyId) throw new Error('The registration confirmed no party');

    const { poolId, baseSymbol, quoteSymbol } = pool;
    const amounts = [
      { instrumentId: baseSymbol, amount: '0.1' },
      { instrumentId: quoteSymbol, amount: '20000' },
    ];
    const funding = await faucet.prepareClaim({ amounts });
    await faucet.submitClaim({ grantId: funding.grantId, signature: wallet.sign(funding.hash) });

    const requestId = randomUUID();
    const quote = await depositRequests.quoteDeposit({ poolId, amount: '0.01', side: 'base', slippageBps: 50 });
    // The demo pool opens at 100,000 quote tokens per base token.
    expect(quote).toMatchObject({ baseAmount: '0.01', quoteAmount: '1000', baseDecimals: 6, quoteDecimals: 6 });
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
    expect(await faucet.listBalances()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ instrumentId: baseSymbol, available: '0.09', locked: '0.01' }),
        expect.objectContaining({ instrumentId: quoteSymbol, available: '19000', locked: '1000' }),
      ]),
    );
    expect(await operator.client.pools.listPools()).toContainEqual(pool);
    await expectProblem(() => depositRequests.listDepositRequests(), 403);
    await expect(operator.client.depositRequests.listDepositRequests({ search: requestId })).resolves.toMatchObject({
      items: [{ requestId, status: 'confirmed', baseAmount: '0.01', quoteAmount: '1000' }],
      nextCursor: null,
    });
  });
});
