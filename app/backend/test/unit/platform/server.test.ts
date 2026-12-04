import { format } from 'node:url';
import { expect, test, vi } from 'vitest';
import { faucetLedger } from '../../../src/faucet/faucet-ledger.js';
import { externalParties } from '../../../src/onboarding/external-parties.js';
import { onboardingLedger } from '../../../src/onboarding/onboarding-ledger.js';
import { backendHost, keycloakIssuer } from '../../../src/platform/config.js';
import type * as server from '../../../src/platform/server.js';
import { createUnusedDatabase } from '../../database-fixture.js';

test('the compiled API starts and protects the onboarding routes', async () => {
  const { createApp } = await vi.importActual<typeof server>('../../../dist/platform/server.js');
  const app = await createApp({
    db: createUnusedDatabase(),
    issuer: keycloakIssuer,
    jwks: () => {
      throw new Error('Anonymous requests do not load signing keys');
    },
    loadOperatorPools: () => {
      throw new Error('Anonymous requests do not read pools');
    },
    loadTraderPools: () => {
      throw new Error('Anonymous requests do not read pools');
    },
    parties: vi.mockObject(externalParties),
    ledger: vi.mockObject(onboardingLedger),
    faucet: vi.mockObject(faucetLedger),
  });
  const instanceId = crypto.randomUUID();
  app.server.prependListener('request', (_request, response) => response.setHeader('x-test-instance', instanceId));
  try {
    await app.listen({ host: backendHost, port: 0 });
    const port = new URL(app.listeningOrigin).port;
    const url = format({ protocol: 'http', hostname: backendHost, port });
    const response = await fetch(url, { redirect: 'manual' });
    expect(response.headers.get('x-test-instance')).toBe(instanceId);
    expect(response.status).toBe(401);
    const mine = await fetch(new URL('/v1/onboardings/mine', url));
    expect(mine.status).toBe(401);
    const limit = Number(response.headers.get('x-ratelimit-limit'));
    expect(limit).toBeGreaterThan(1);
    expect(response.headers.get('x-ratelimit-remaining')).toBe(String(limit - 1));
    expect(mine.headers.get('x-ratelimit-remaining')).toBe(String(limit - 2));
  } finally {
    await app.close();
  }
});
