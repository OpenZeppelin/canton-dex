import { randomUUID } from 'node:crypto';
import type { SwapAuthorization } from '@canton-dex/shared';
import { describe, expect, it, vi } from 'vitest';
import * as liquidity from '../../../src/liquidity-requests/workflow.js';
import { depositPoolId as poolId } from '../../deposit-fixture.js';
import { mockSwapVenue, pauseSwapPool, swapHistoryForTest } from '../../swap-fixture.js';
import { hasDatabase, toSubject, useOnboardingApp } from '../onboarding/harness.js';

const requestId = randomUUID();
const authorization = `/v1/swaps/authorization?poolId=${poolId}`;
const requests = '/v1/swap-requests';
const dispatch = `${requests}/${requestId}/dispatch`;
const grantCid = 'access';
const settlementDeadline = new Date(Date.now() + 300_000).toISOString();

describe.skipIf(!hasDatabase)('swap authorization and activity', () => {
  const app = useOnboardingApp();

  it.each<[string, string, object?]>([
    ['an amount in authorization', authorization + '&amountIn=1'],
    ['a minimum in dispatch', dispatch, { poolId, grantCid, settlementDeadline, minOut: '2' }],
  ])('rejects %s at the HTTP boundary', async (label, url, body) => {
    const response = await app.request(toSubject('swap', label), body ? 'PUT' : 'GET', url, body);
    expect(response.statusCode).toBe(400);
  });

  it('refuses new swap quotes, authorizations and CIP-0103 dispatches while paused', async () => {
    const subject = 'swap-paused';
    const partyId = 'paused-trader::participant';
    vi.spyOn(liquidity, 'requireSigningParty').mockResolvedValue({ wallet: 'cip103', partyId });
    const { scan } = mockSwapVenue(partyId);
    await pauseSwapPool(app.db);
    const responses = [
      await app.request(subject, 'GET', `/v1/swaps/snapshot?poolId=${poolId}`),
      await app.request(subject, 'GET', authorization),
      await app.request(subject, 'PUT', dispatch, { poolId, grantCid, settlementDeadline }),
    ];
    expect(responses.map((response) => response.statusCode)).toEqual([409, 409, 409]);
    expect(scan).not.toHaveBeenCalled();
  });

  it('uses only the two token factories and reserves a valid CIP-0103 dispatch once', async () => {
    const subject = 'swap-dispatch';
    const partyId = 'trader::participant';
    vi.spyOn(liquidity, 'requireSigningParty').mockResolvedValue({ wallet: 'cip103', partyId });
    const { config, scan } = mockSwapVenue(partyId);
    const factory = (allocationFactory: string) => ({ allocationFactory });
    config.value.factories = { base: factory('a'), quote: factory('b'), lp: factory('unused') };
    const auth = (await app.request(subject, 'GET', authorization)).json<SwapAuthorization>();
    expect(auth.command.disclosedContracts.map((c) => c.contractId)).toEqual([grantCid, poolId, 'config', 'a', 'b']);
    const claim = (changes = {}) =>
      app.request(subject, 'PUT', dispatch, { poolId, grantCid, settlementDeadline, ...changes });
    scan
      .mockRejectedValueOnce(new Error('History unavailable'))
      .mockResolvedValue({ ...swapHistoryForTest, endOffset: 7 });
    expect((await claim()).statusCode).toBe(503);
    expect((await claim({ grantCid: 'old' })).statusCode).toBe(409);
    expect((await claim({ settlementDeadline: new Date().toISOString() })).statusCode).toBe(409);
    const results = await Promise.all([claim(), claim()]);
    expect(results.map(({ statusCode }) => statusCode).toSorted()).toEqual([200, 409]);
    const saved = await app.db
      .selectFrom('swap_dispatches')
      .select('begin_offset')
      .where('request_id', '=', requestId)
      .executeTakeFirstOrThrow();
    expect(saved.begin_offset).toBe('7');
    await app.restart();
    expect((await claim()).statusCode).toBe(409);
  });
});
