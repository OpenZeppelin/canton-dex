/** Development administration of operator succession, using the DVV or configured successor identity. */
import { fixtureParty } from '../bootstrap/fixtures.js';
import { ServiceCredentials } from '../canton/credentials.js';
import { LedgerHttp } from '../canton/http.js';
import { Ledger } from '../canton/ledger.js';
import { CantonOperatorSuccession } from '../canton/operator-succession.js';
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
  const [dvv, operator, successor] = await Promise.all([
    fixtureParty(db, 'dvv'),
    fixtureParty(db, 'operator'),
    fixtureParty(db, 'successor'),
  ]);
  function succession(fixture: Awaited<ReturnType<typeof fixtureParty>>, clientSecret: string) {
    const ledger = Ledger.service(
      new LedgerHttp(config.ledgerApiUrl),
      new ServiceCredentials(config.ledgerTokenUrl, {
        userId: fixture.userId,
        clientId: fixture.clientId,
        clientSecret,
      }),
    );
    return new CantonOperatorSuccession(ledger, dvv.party);
  }
  const authority = succession(dvv, config.dvvClientSecret);
  const operators = new Map([
    [operator.party, succession(operator, config.operator.clientSecret)],
    [successor.party, succession(successor, config.successorClientSecret)],
  ]);
  if (action === 'propose' && target) {
    if (!operators.has(target)) throw new Error('Choose a configured successor');
    await proposeOperatorChange(new GovernanceStore(db), authority, target);
    console.log('Operator proposed for every pool. Pools remain paused.');
  } else if (action === 'withdraw') {
    await authority.decideAll(action);
    console.log('All operator proposals withdrawn. Pools remain paused.');
  } else {
    const pools = await authority.snapshot();
    const party = action === 'approve-access' ? pools[0]?.currentOperator : pools[0]?.proposal?.successor;
    const ledger = party === undefined ? undefined : operators.get(party);
    if (!ledger) throw new Error('There is no configured operator for this action');
    if (action === 'approve-access' && target && trader) {
      console.log(`Approved access: ${await ledger.approveAccess(target, trader)}`);
    } else if (action === 'accept' || action === 'reject') {
      await ledger.decideAll(action);
      console.log(`Confirmed ${action} for every pool. Pools remain paused.`);
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await db.destroy();
}
