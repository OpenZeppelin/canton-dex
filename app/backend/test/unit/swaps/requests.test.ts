import { randomUUID } from 'node:crypto';
import type { SwapAuthorization } from '@canton-dex/shared';
import { describe, expect, it, vi } from 'vitest';
import * as liquidity from '../../../src/liquidity-requests/workflow.js';
import { depositPoolId as poolId } from '../../deposit-fixture.js';
import { mockSwapVenue, pauseSwapPool } from '../../swap-fixture.js';
import { hasDatabase, toSubject, useOnboardingApp } from '../onboarding/harness.js';

const requestId = randomUUID();
const authorization = `/v1/swaps/authorization?poolId=${poolId}`;
const requests = '/v1/swap-requests';
const grantCid = 'access';

describe.skipIf(!hasDatabase)('swap authorization and activity', () => {
  const app = useOnboardingApp();

  it.each<[string, string, object?]>([
    ['an amount in authorization', authorization + '&amountIn=1'],
    ['an amount in a status check', `${requests}/${requestId}/status?grantCid=${grantCid}&amountIn=1`],
  ])('rejects %s at the HTTP boundary', async (label, url, body) => {
    const response = await app.request(toSubject('swap', label), body ? 'PUT' : 'GET', url, body);
    expect(response.statusCode).toBe(400);
  });

  it('refuses new swap quotes and authorizations while paused', async () => {
    const subject = 'swap-paused';
    const partyId = 'paused-trader::participant';
    vi.spyOn(liquidity, 'requireSigningParty').mockResolvedValue({ wallet: 'cip103', partyId });
    const { scan } = mockSwapVenue(partyId);
    await pauseSwapPool(app.db);
    const responses = [
      await app.request(subject, 'GET', `/v1/swaps/snapshot?poolId=${poolId}`),
      await app.request(subject, 'GET', authorization),
    ];
    expect(responses.map((response) => response.statusCode)).toEqual([409, 409]);
    expect(scan).not.toHaveBeenCalled();
  });

  it('discloses only the two token factories to a CIP-0103 wallet', async () => {
    const partyId = 'trader::participant';
    vi.spyOn(liquidity, 'requireSigningParty').mockResolvedValue({ wallet: 'cip103', partyId });
    const { config } = mockSwapVenue(partyId);
    const factory = (allocationFactory: string) => ({ allocationFactory });
    config.value.factories = { base: factory('a'), quote: factory('b'), lp: factory('unused') };
    const auth = (await app.request('swap-factories', 'GET', authorization)).json<SwapAuthorization>();
    expect(auth.command.disclosedContracts.map((c) => c.contractId)).toEqual([grantCid, poolId, 'config', 'a', 'b']);
  });
});
