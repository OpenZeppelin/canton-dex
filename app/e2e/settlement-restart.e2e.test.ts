/**
 * The backend keeps what it recorded across a restart: a paused pool stays paused and its queued requests settle once
 * the operator resumes it. The scenario restarts the backend container, so it runs alone, after the other files.
 */
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import {
  backendUrl,
  loadRequestStatus,
  quoteDeposit,
  registerSnapPoolTrader,
  signDepositSubmission,
  waitForResult,
  waitUntil,
} from './stack.js';
import { seedTestPool } from './venue.js';

/** The backend applies its schema and starts its polling before it answers again. */
const restartTimeoutMs = 120_000;
const scenarioTimeoutMs = 240_000;

const runCompose = (args: string[]) =>
  execFileSync('./scripts/compose.sh', args, { cwd: new URL('..', import.meta.url), encoding: 'utf8' }).trim();

/** When this stack's backend container started; it fails for a backend that runs outside Compose. */
function loadBackendStartedAt() {
  const container = runCompose(['ps', '-q', 'backend']);
  if (!container) throw new Error('This scenario restarts the backend container, and none runs');
  return execFileSync('docker', ['inspect', '-f', '{{.State.StartedAt}}', container], { encoding: 'utf8' }).trim();
}

/** Restarts this stack's backend container and waits until it answers again. */
async function restartBackend() {
  const startedAt = loadBackendStartedAt();
  runCompose(['restart', 'backend']);
  expect(loadBackendStartedAt()).not.toBe(startedAt);
  await waitUntil(async () => {
    expect((await fetch(`${backendUrl}/v1/me`)).status).toBe(401);
  }, restartTimeoutMs);
}

it(
  'keeps a paused pool and its queued request across a backend restart, and settles the request once resumed',
  async (context) => {
    const { operator, pool } = await seedTestPool(context);
    const trader = await registerSnapPoolTrader(operator, pool);
    const submit = await signDepositSubmission(trader, await quoteDeposit(trader, pool, '0.01'));
    await operator.client.admin.pausePool(pool.poolId);
    const request = await submit();

    await restartBackend();

    expect(await loadRequestStatus(request)).toMatchObject({ outcome: 'confirmed', result: { outcome: 'queued' } });
    expect(await operator.client.pools.listPools()).toContainEqual(
      expect.objectContaining({ poolId: pool.poolId, paused: true }),
    );
    await operator.client.admin.resumePool(pool.poolId);
    await waitForResult(request, 'settled');
  },
  scenarioTimeoutMs,
);
