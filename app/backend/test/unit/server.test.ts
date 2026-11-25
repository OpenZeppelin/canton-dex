import { format } from 'node:url';
import { expect, test, vi } from 'vitest';
import { CantonExternalParties } from '../../src/canton/external-parties.js';
import { onboardingLedger } from '../../src/canton/onboarding-ledger.js';
import { backendHost, databaseConfig, keycloakIssuer } from '../../src/platform/config.js';
import { createDatabase } from '../../src/platform/database.js';
import type * as server from '../../src/platform/server.js';

test('the compiled API starts and protects the onboarding routes', async () => {
  const { createApp } = await vi.importActual<typeof server>('../../dist/platform/server.js');
  const db = createDatabase(databaseConfig, () => {});
  const app = await createApp({
    db,
    issuer: keycloakIssuer,
    keys: () => { throw new Error('Anonymous requests do not load signing keys'); },
    operatorPools: () => { throw new Error('Anonymous requests do not read pools'); },
    parties: new CantonExternalParties(),
    issuance: onboardingLedger,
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
    expect((await fetch(new URL('/v1/onboardings/mine', url))).status).toBe(401);
  } finally {
    await app.close();
  }
});
