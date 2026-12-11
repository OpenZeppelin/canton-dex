/**
 * Seeds a pool of its own for a scenario that moves the pool's price, so the demo pools keep the prices the other
 * scenarios read. The participant administrator grants itself the operator's and the DVV's rights while it seeds the
 * pool through the venue's factory and registry, and while it archives the pool afterwards.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { requireObject, requireText } from '../backend/src/canton/helpers.js';
import type { Command, Ledger } from '../backend/src/canton/ledger.js';
import { loadPackages } from '../backend/src/venue/packages.js';
import { listDelegatedPools, listVenueContracts, operatorLedger } from '../backend/src/venue/pools.js';
import { createAdministratorLedger } from '../demo/identities.js';
import { demoQuoteInstrumentId, toLpSymbol } from '../demo/pool-catalog.js';
import { ADD_POOL_CHOICE, BOOTSTRAP_TICKET_TEMPLATE } from '../demo/script-runner.js';
import { partyPrefix, unseededVenueMessage, type Session } from './stack.js';

/** The seed opens the pool at the demo bitcoin pool's price, in the tokens the faucet hands out. */
const testPoolSeed = {
  baseInstrumentId: 'dCBTC',
  baseAmount: '1',
  quoteInstrumentId: demoQuoteInstrumentId,
  quoteAmount: '100000',
};

/** The participant administrator's ledger, with credentials that the Keycloak module keeps out of the app's env files. */
function loadAdministratorLedger() {
  const env = parseEnv(
    readFileSync(new URL('../docker/modules/keycloak/env/app-provider/on/oauth2.env', import.meta.url), 'utf8'),
  );
  return createAdministratorLedger((name) => requireText(env[name]));
}

/** Submits the commands as the venue's parties, with their rights granted for the submission only. */
async function submitAsVenue(administrator: Ledger, parties: readonly string[], commands: readonly Command[]) {
  const { user } = await administrator.loadSdk();
  const userRights = { actAs: [...parties] };
  await user.rights.grant({ userId: administrator.identity.userId, userRights });
  try {
    await administrator.submit(parties, [], commands);
  } finally {
    await user.rights.revoke({ userId: administrator.identity.userId, userRights });
  }
}

/** Seeds a dCBTC/cUSDC pool and returns it as the operator lists it. The stack's demo package defines `AddPool`. */
export async function seedTestPool(operatorSession: Session) {
  const administrator = loadAdministratorLedger();
  const operator = await operatorLedger.loadPrimaryParty();
  const [delegated] = (await listDelegatedPools(operator)) ?? [];
  if (!delegated) throw new Error(unseededVenueMessage);
  const { dvv } = delegated;
  const templates = await loadPackages();
  const factory = (await listVenueContracts(dvv, [templates.factory])).find(
    ({ value }) => value.venueOperator === operator,
  );
  if (!factory) throw new Error('The venue has no pool factory');
  const registry = requireText(requireObject(requireObject(delegated.factories).base).allocationFactory);
  // `AddPool` checks no other pool's ID, so a whole UUID keeps a pool that an interrupted run left from sharing it.
  const poolId = `${partyPrefix}:e2e-${randomUUID()}`;
  await submitAsVenue(
    administrator,
    [operator, dvv],
    [
      {
        CreateAndExerciseCommand: {
          templateId: `#canton-dex-demo:${BOOTSTRAP_TICKET_TEMPLATE}`,
          createArguments: { operator, dvv },
          choice: ADD_POOL_CHOICE,
          choiceArgument: { factory: factory.contractId, registry, pool: { poolId, ...testPoolSeed } },
        },
      },
    ],
  );
  const pool = (await operatorSession.client.pools.listPools()).find(({ lpSymbol }) => lpSymbol === toLpSymbol(poolId));
  if (!pool) throw new Error(`The operator does not list the seeded pool ${poolId}`);
  return {
    pool,
    /** Archives the pool with its configuration and state, so later runs list only the demo pools. */
    archive: async () => {
      const contracts = await listVenueContracts(dvv, [templates.pool, templates.config, templates.state]);
      const archives = contracts
        .filter(({ contractId, value }) => contractId === pool.poolId || value.poolCid === pool.poolId)
        .map(({ templateId, contractId }) => ({
          ExerciseCommand: { templateId, contractId, choice: 'Archive', choiceArgument: {} },
        }));
      await submitAsVenue(administrator, [dvv], archives);
    },
  };
}
