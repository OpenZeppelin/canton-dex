/**
 * The venue's own tooling for scenarios: the participant administrator acts as the operator and the DVV to seed a pool
 * through the venue's factory and registry, cancel an allocation as its executor, or archive a pool.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import type { PoolSummary } from '@canton-dex/client';
import { ALLOCATION_CANCEL_CHOICE, ALLOCATION_INTERFACE_ID, EMPTY_EXTRA_ARGS } from '@canton-dex/shared';
import type { TestContext } from 'vitest';
import { requireObject, requireText } from '../backend/src/canton/helpers.js';
import type { Command } from '../backend/src/canton/ledger.js';
import { loadPackages } from '../backend/src/venue/packages.js';
import { listDelegatedPools, listVenueContracts, operatorLedger } from '../backend/src/venue/pools.js';
import { createAdministratorLedger } from '../demo/identities.js';
import { demoQuoteInstrumentId, toLpSymbol } from '../demo/pool-catalog.js';
import { ADD_POOL_CHOICE, BOOTSTRAP_TICKET_TEMPLATE } from '../demo/script-runner.js';
import { expectPoolHoldsItsState } from './invariants.js';
import { partyPrefix, signInAsOperator, unseededVenueMessage, waitUntil } from './stack.js';

/** The seed opens the pool at the demo bitcoin pool's price, in the tokens the faucet hands out. */
const testPoolSeed = {
  baseInstrumentId: 'dCBTC',
  baseAmount: '1',
  quoteInstrumentId: demoQuoteInstrumentId,
  quoteAmount: '100000',
};

/** The participant administrator's ledger, with credentials that the Keycloak module keeps out of the app's env files. */
const administrator = createAdministratorLedger((name) =>
  requireText(
    parseEnv(
      readFileSync(new URL('../docker/modules/keycloak/env/app-provider/on/oauth2.env', import.meta.url), 'utf8'),
    )[name],
  ),
);

/**
 * The venue's parties and templates, once the administrator may act as the operator and the DVV. The administrator can
 * grant itself any right, so it keeps the grant rather than revoke it, which files running in parallel would race on.
 */
const venue = (async () => {
  const operatorParty = await operatorLedger.loadPrimaryParty();
  const [delegated] = (await listDelegatedPools(operatorParty)) ?? [];
  if (!delegated) throw new Error(unseededVenueMessage);
  const { user } = await administrator.loadSdk();
  await user.rights.grant({
    userId: administrator.identity.userId,
    userRights: { actAs: [operatorParty, delegated.dvv] },
  });
  return { operatorParty, delegated, dvv: delegated.dvv, templates: await loadPackages() };
})();

const submitAsVenue = (parties: readonly string[], commands: readonly Command[]) =>
  administrator.submit(parties, [], commands);

/** Archives the pool with its configuration and state, so later runs list only the demo pools. */
async function archivePool({ poolId }: PoolSummary) {
  const { dvv, templates } = await venue;
  const contracts = await listVenueContracts(dvv, [templates.pool, templates.config, templates.state]);
  await submitAsVenue(
    [dvv],
    contracts
      .filter(({ contractId, value }) => contractId === poolId || value.poolCid === poolId)
      .map(({ templateId, contractId }) => ({
        ExerciseCommand: { templateId, contractId, choice: 'Archive', choiceArgument: {} },
      })),
  );
}

/**
 * Seeds a dCBTC/cUSDC pool for the scenario of the test context and returns it with the operator's session. Concurrent
 * scenarios each pass their own context, so each cleans up its own pool. Once the scenario ends, pauses the pool, so the
 * backend leaves any request the scenario left behind, expects its holdings to match its state, and archives it. The
 * stack's demo package defines `AddPool`.
 */
export async function seedTestPool({ onTestFinished }: TestContext) {
  const operator = await signInAsOperator();
  const { operatorParty, delegated, dvv, templates } = await venue;
  const factory = (await listVenueContracts(dvv, [templates.factory])).find(
    ({ value }) => value.venueOperator === operatorParty,
  );
  if (!factory) throw new Error('The venue has no pool factory');
  const registry = requireText(requireObject(requireObject(delegated.factories).base).allocationFactory);
  // `AddPool` checks no other pool's ID, so a whole UUID keeps a pool that an interrupted run left from sharing it.
  const poolId = `${partyPrefix}:e2e-${randomUUID()}`;
  await submitAsVenue(
    [operatorParty, dvv],
    [
      {
        CreateAndExerciseCommand: {
          templateId: `#canton-dex-demo:${BOOTSTRAP_TICKET_TEMPLATE}`,
          createArguments: { operator: operatorParty, dvv },
          choice: ADD_POOL_CHOICE,
          choiceArgument: { factory: factory.contractId, registry, pool: { poolId, ...testPoolSeed } },
        },
      },
    ],
  );
  const pool = (await operator.client.pools.listPools()).find(({ lpSymbol }) => lpSymbol === toLpSymbol(poolId));
  if (!pool) throw new Error(`The operator does not list the seeded pool ${poolId}`);
  onTestFinished(async () => {
    await (await signInAsOperator()).client.admin.pausePool(pool.poolId);
    try {
      // A settlement pass already running when the pool paused may still commit.
      await waitUntil(() => expectPoolHoldsItsState(pool));
    } finally {
      await archivePool(pool);
    }
  });
  return { operator, pool };
}

/** Cancels the allocation as its executor, the venue's DVV, as only the venue may before the settlement deadline. */
export async function cancelAllocationAsVenue(allocationCid: string) {
  const { dvv } = await venue;
  await submitAsVenue(
    [dvv],
    [
      {
        ExerciseCommand: {
          templateId: ALLOCATION_INTERFACE_ID,
          contractId: allocationCid,
          choice: ALLOCATION_CANCEL_CHOICE,
          choiceArgument: { actors: [dvv], extraArgs: EMPTY_EXTRA_ARGS },
        },
      },
    ],
  );
}
