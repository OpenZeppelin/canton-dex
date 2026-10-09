/**
 * Runs development operator-succession and pool-access commands with the DVV's or acting
 * party's service identity.
 */
import { fixtureParty } from '../bootstrap/fixtures.js';
import { ServiceCredentials } from '../canton/credentials.js';
import { LedgerHttp } from '../canton/http.js';
import { Ledger } from '../canton/ledger.js';
import { configuredOperatorLedgers } from '../canton/operator-identities.js';
import { CantonOperatorSuccession } from '../canton/operator-succession.js';
import { DEMO_PARTIES } from '../demo/parties.js';
import { GovernanceStore } from '../governance/store.js';
import { proposeOperatorChange } from '../governance/workflow.js';
import { loadConfig } from '../platform/config.js';
import { createDatabase } from '../platform/database.js';

const USAGE =
  'Usage: change-operator.sh propose SUCCESSOR_PARTY | accept | reject | withdraw | approve-access POOL_CID TRADER_PARTY';
const [action, target, trader, ...extra] = process.argv.slice(2);
if (
  extra.length > 0 ||
  !(
    (action === 'propose' && target && trader === undefined) ||
    (action === 'approve-access' && target && trader) ||
    ((action === 'accept' || action === 'reject' || action === 'withdraw') && target === undefined)
  )
)
  throw new Error(USAGE);

const config = loadConfig(process.env);
const db = createDatabase(config.database, (error) => {
  console.warn('Idle PostgreSQL connection failed', error);
});
try {
  const dvv = await fixtureParty(db, DEMO_PARTIES.dvv.name);
  const http = new LedgerHttp(config.ledgerApiUrl);
  const authority = new CantonOperatorSuccession(
    Ledger.service(
      http,
      new ServiceCredentials(config.ledgerTokenUrl, {
        userId: dvv.userId,
        clientId: dvv.clientId,
        clientSecret: config.dvvClientSecret,
      }),
    ),
    dvv.party,
  );
  if (action === 'propose' && target) {
    if (target === dvv.party) throw new Error('The successor must differ from the DVV');
    await proposeOperatorChange(new GovernanceStore(db), authority, target);
    console.log('Operator proposed for every pool. Pools remain paused.');
  } else if (action === 'withdraw') {
    await authority.decideAll(action);
    console.log('All operator proposals withdrawn. Pools remain paused.');
  } else {
    const ledgers = await configuredOperatorLedgers(
      http,
      config.ledgerTokenUrl,
      Ledger.service(http, new ServiceCredentials(config.ledgerTokenUrl, config.operator)),
      config.operatorIdentities,
    );
    const pools = await authority.snapshot();
    const party =
      action === 'approve-access'
        ? pools.find((pool) => pool.poolId === target)?.currentOperator
        : pools[0]?.proposal?.successor;
    const ledger = party === undefined ? undefined : ledgers.get(party);
    if (!ledger) throw new Error('There is no configured operator for this action');
    const actor = new CantonOperatorSuccession(ledger, dvv.party);
    if (action === 'approve-access' && target && trader) {
      console.log(`Approved access: ${await actor.approveAccess(target, trader)}`);
    } else if (action === 'accept' || action === 'reject') {
      await actor.decideAll(action);
      console.log(`Confirmed ${action} for every pool. Pools remain paused.`);
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await db.destroy();
}
