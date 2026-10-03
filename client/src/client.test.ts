import { describe, expect, it } from 'vitest';
import { createDexClient } from './client.js';
import { DexClientError } from './errors.js';
import { COMPLETED_ONBOARDING, jsonResponse, recordFetch } from './test-support.js';

describe('two clients in one process', () => {
  it('authenticate independently, with no shared session', async () => {
    const alice = recordFetch(() => jsonResponse(200, COMPLETED_ONBOARDING));
    const operator = recordFetch(() => jsonResponse(200, [COMPLETED_ONBOARDING]));

    const traderClient = createDexClient({
      baseUrl: 'https://venue.example.com',
      getAccessToken: () => 'alice-token',
      fetchImpl: alice.fetchImpl,
    });
    const operatorClient = createDexClient({
      baseUrl: 'https://venue.example.com',
      getAccessToken: () => 'operator-token',
      fetchImpl: operator.fetchImpl,
    });

    await traderClient.onboarding.get('7f1c3d9e-0000-4000-8000-000000000001');
    await operatorClient.admin.listOnboardings();

    expect(alice.calls[0]?.headers['authorization']).toBe('Bearer alice-token');
    expect(operator.calls[0]?.headers['authorization']).toBe('Bearer operator-token');
    expect(alice.calls).toHaveLength(1);
    expect(operator.calls).toHaveLength(1);
  });

  it('do not let one signed-out client stop the other', async () => {
    const working = recordFetch(() => jsonResponse(200, [COMPLETED_ONBOARDING]));
    const signedOut = createDexClient({
      baseUrl: '/api',
      getAccessToken: () => null,
      fetchImpl: working.fetchImpl,
    });
    const signedIn = createDexClient({
      baseUrl: '/api',
      getAccessToken: () => 'token',
      fetchImpl: working.fetchImpl,
    });

    await expect(signedOut.admin.listOnboardings()).rejects.toBeInstanceOf(DexClientError);
    await expect(signedIn.admin.listOnboardings()).resolves.toHaveLength(1);
    // One request in total: the signed-out client sent none.
    expect(working.calls).toHaveLength(1);
  });

  it('reaches different deployments from the same process', async () => {
    const staging = recordFetch(() => jsonResponse(200, []));
    const local = recordFetch(() => jsonResponse(200, []));

    await createDexClient({
      baseUrl: 'https://staging.example.com/dex',
      getAccessToken: () => 'token',
      fetchImpl: staging.fetchImpl,
    }).admin.listOnboardings();
    await createDexClient({
      baseUrl: '/api',
      getAccessToken: () => 'token',
      fetchImpl: local.fetchImpl,
    }).admin.listOnboardings();

    expect(staging.calls[0]?.url).toBe('https://staging.example.com/dex/v1/admin/onboardings');
    expect(local.calls[0]?.url).toBe('/api/v1/admin/onboardings');
  });
});
