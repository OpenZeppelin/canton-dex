import { createDexClient } from '@canton-dex/client';
import { BASIS_POINTS, calculateSwapQuote, decimalToUnits, isSameAmount, type SwapDirection } from '@canton-dex/shared';
import { expect, it, vi } from 'vitest';
import { backendUrl, expectProblem, listActiveContracts, loadSeededVenue, registerVerifiedTrader } from './stack.js';

it('reviews both swap directions locally with only a grant to the selected pool', async () => {
  const {
    operator,
    delegatedPools: [pool, otherPool],
  } = await loadSeededVenue();
  if (!pool?.reserves || !otherPool) throw new Error('The venue did not seed both pools');
  const { trader, partyId } = await registerVerifiedTrader(operator, pool.poolId);

  await expectProblem(() => trader.client.swaps.loadSwapSnapshot(otherPool.poolId), 403);
  const before = await listActiveContracts(trader, partyId);
  const fetchImpl = vi.fn(fetch);
  const { swaps } = createDexClient({ baseUrl: backendUrl, loadAccessToken: () => trader.accessToken, fetchImpl });
  const snapshot = await swaps.loadSwapSnapshot(pool.poolId);
  expect(snapshot).toMatchObject({
    baseDecimals: pool.baseDecimals,
    quoteDecimals: pool.quoteDecimals,
    disclosedState: { contractId: snapshot.stateCid, templateId: expect.stringMatching(/:Pool:PoolState$/) as string },
  });
  expect(isSameAmount(snapshot.baseReserve, pool.reserves.baseReserve)).toBe(true);
  expect(isSameAmount(snapshot.quoteReserve, pool.reserves.quoteReserve)).toBe(true);
  expect(snapshot.disclosedState.createdEventBlob.length).toBeGreaterThan(0);
  expect(before.map(({ contractId }) => contractId)).not.toContain(snapshot.stateCid);

  function reviewQuote(direction: SwapDirection, amountIn: string, reserveOut: string, toleranceBps: number) {
    const quote = calculateSwapQuote({ direction, amountIn, toleranceBps }, snapshot);
    if (quote.outcome !== 'quoted') throw new Error(`Swap review failed: ${quote.outcome}`);
    const estimate = decimalToUnits(quote.amounts.amountOut);
    const minimum = decimalToUnits(quote.amounts.minOut);
    expect(estimate).toBeGreaterThan(0n);
    expect(estimate).toBeLessThan(decimalToUnits(reserveOut));
    expect(minimum).toBeLessThanOrEqual(estimate);
    expect(minimum * BigInt(BASIS_POINTS)).toBeGreaterThanOrEqual(estimate * BigInt(BASIS_POINTS - toleranceBps));
  }
  reviewQuote('BaseToQuote', snapshot.baseReserve, snapshot.quoteReserve, 0);
  reviewQuote('QuoteToBase', snapshot.quoteReserve, snapshot.baseReserve, 100);
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(fetchImpl).toHaveBeenCalledWith(
    `${backendUrl}/v1/swaps/snapshot?${new URLSearchParams({ poolId: pool.poolId }).toString()}`,
    expect.objectContaining({ method: 'GET', body: null }),
  );
  const after = await listActiveContracts(trader, partyId);
  expect(after.map(({ contractId }) => contractId).toSorted()).toEqual(
    before.map(({ contractId }) => contractId).toSorted(),
  );
});
