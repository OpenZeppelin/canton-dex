import { format } from 'node:url';
import { expect, test, vi } from 'vitest';
import type * as parties from '../../src/onboarding/external-parties.js';
import type * as onboarding from '../../src/onboarding/onboarding-ledger.js';
import { backendHost, databaseConfig, keycloakIssuer } from '../../src/platform/config.js';
import { createDatabase } from '../../src/platform/database.js';
import type * as server from '../../src/platform/server.js';

test('the compiled API starts and protects the onboarding routes', async () => {
  const [{ createApp }, { externalParties }, { onboardingLedger }] = await Promise.all([
    vi.importActual<typeof server>('../../dist/platform/server.js'),
    vi.importActual<typeof parties>('../../dist/onboarding/external-parties.js'),
    vi.importActual<typeof onboarding>('../../dist/onboarding/onboarding-ledger.js'),
  ]);
  const db = createDatabase(databaseConfig, () => {});
  const app = await createApp({
    db,
    issuer: keycloakIssuer,
    jwks: () => {
      throw new Error('Anonymous requests do not load signing keys');
    },
    operatorPools: () => {
      throw new Error('Anonymous requests do not read pools');
    },
    parties: externalParties,
    ledger: onboardingLedger,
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
