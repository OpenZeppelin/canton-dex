import { describe, expect, it } from 'vitest';
import type { DexBackend } from '../lib/api/demo';
import { createFixtureBackend } from '../mocks/client';
import { ACCOUNT_ALICE, ACCOUNT_BOB, ACCOUNT_OPERATOR } from '../mocks/data';
import { createDemoState } from '../mocks/store';

const INITIAL_POOL = 'pool-usdc-eurc';
const OTHER_POOL = 'pool-cc-usdc';

async function onboard(backend: DexBackend, accountId = ACCOUNT_ALICE) {
  const trader = backend.clientFor(accountId)!;
  const operator = backend.clientFor(ACCOUNT_OPERATOR)!.client;
  const application = await trader.client.onboarding.submitApplication({
    legalName: 'Example Trader',
    countryCode: 'AR',
    documentReferences: ['doc://test/identity'],
  });
  await operator.admin.reviewOnboarding(application.id, {
    decision: 'APPROVED',
    partyHint: `dex_${accountId.replaceAll('-', '_')}`,
    approvedPoolIds: [INITIAL_POOL],
  });
  await trader.demo.onboarding.registerParty(application.id);
  await trader.client.onboarding.mine();
  expect((await trader.client.onboarding.mine())?.status).toBe('COMPLETED');
  return trader;
}

function fixture() {
  const state = createDemoState();
  const backend = createFixtureBackend({ state, latencyMs: 0 });
  return { state, backend, operator: backend.clientFor(ACCOUNT_OPERATOR)!.client };
}

describe('demo pool access', () => {
  it('shows every pool before onboarding without granting access', async () => {
    const { backend } = fixture();
    const trader = backend.clientFor(ACCOUNT_ALICE)!;

    expect(await trader.client.pools.list()).toHaveLength(2);
    expect(await trader.client.pools.access()).toEqual([
      { poolId: INITIAL_POOL, hasAccess: false, request: null },
      { poolId: OTHER_POOL, hasAccess: false, request: null },
    ]);
    expect(await trader.demo.swaps.eligiblePools()).toEqual([]);
    await expect(trader.client.pools.requestAccess(OTHER_POOL)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('requires operator approval for a pool created after onboarding without changing onboarding history', async () => {
    const { state, backend, operator } = fixture();
    const trader = await onboard(backend);
    const history = await trader.client.onboarding.mine();
    const newPool = { ...state.pools[0]!, poolId: 'pool-after-onboarding', name: 'New pool' };
    state.pools.push(newPool);

    expect((await trader.client.pools.list()).map((pool) => pool.poolId)).toContain(newPool.poolId);
    const request = await trader.client.pools.requestAccess(newPool.poolId);
    expect(request).toMatchObject({ poolId: newPool.poolId, status: 'PENDING' });
    expect(await trader.client.pools.requestAccess(newPool.poolId)).toEqual(request);
    expect(await operator.governance.listAccessRequests()).toEqual([request]);
    expect((await trader.demo.swaps.eligiblePools()).map((pool) => pool.poolId)).toEqual([INITIAL_POOL]);
    await expect(trader.demo.swaps.requestQuote({
      poolId: newPool.poolId, direction: 'BaseToQuote', amountIn: '1', slippageBps: 50,
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await operator.governance.decideAccessRequest(request.id, 'approve');

    expect((await trader.client.pools.access()).find((item) => item.poolId === newPool.poolId))
      .toMatchObject({ hasAccess: true, request: { status: 'APPROVED' } });
    expect((await trader.demo.swaps.eligiblePools()).map((pool) => pool.poolId))
      .toEqual([INITIAL_POOL, newPool.poolId]);
    await expect(trader.demo.swaps.requestQuote({
      poolId: newPool.poolId, direction: 'BaseToQuote', amountIn: '1', slippageBps: 50,
    })).resolves.toMatchObject({ poolId: newPool.poolId });
    expect(await trader.client.onboarding.mine()).toEqual(history);
  });

  it('allows a fresh request after rejection and refuses conflicting reviews', async () => {
    const { backend, operator } = fixture();
    const trader = await onboard(backend);
    const request = await trader.client.pools.requestAccess(OTHER_POOL);
    const rejected = await operator.governance.decideAccessRequest(request.id, 'reject');
    expect(await operator.governance.decideAccessRequest(request.id, 'reject')).toEqual(rejected);
    await expect(operator.governance.decideAccessRequest(request.id, 'approve'))
      .rejects.toMatchObject({ code: 'CONFLICT' });

    const retry = await trader.client.pools.requestAccess(OTHER_POOL);
    expect(retry.id).not.toBe(request.id);
    expect(retry.status).toBe('PENDING');
    expect((await trader.client.pools.access()).find((item) => item.poolId === OTHER_POOL)?.request)
      .toEqual(retry);
  });

  it('keeps requests private between traders and reserves review for the operator', async () => {
    const { backend } = fixture();
    const alice = await onboard(backend);
    const bob = await onboard(backend, ACCOUNT_BOB);
    const request = await alice.client.pools.requestAccess(OTHER_POOL);

    expect((await bob.client.pools.access()).find((item) => item.poolId === OTHER_POOL))
      .toEqual({ poolId: OTHER_POOL, hasAccess: false, request: null });
    await expect(bob.client.governance.listAccessRequests()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(alice.client.governance.decideAccessRequest(request.id, 'approve'))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects requests for accessible or missing pools', async () => {
    const { backend } = fixture();
    const trader = await onboard(backend);

    await expect(trader.client.pools.requestAccess(INITIAL_POOL)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(trader.client.pools.requestAccess('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
