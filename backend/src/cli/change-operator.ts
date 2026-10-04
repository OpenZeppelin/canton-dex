/** Development administration of operator succession, using the DVV or configured successor identity. */
import { fixtureParty } from '../bootstrap/fixtures.js';
import { ServiceCredentials } from '../canton/credentials.js';
import { LedgerHttp } from '../canton/http.js';
import { Ledger } from '../canton/ledger.js';
import { CantonOperatorSuccession } from '../canton/operator-succession.js';
import { loadConfig } from '../platform/config.js';
import { createDatabase } from '../platform/database.js';
import { PoolStore } from '../pools/store.js';

const USAGE =
  'Usage: change-operator.sh propose POOL_CID SUCCESSOR_PARTY | accept PROPOSAL_CID | reject PROPOSAL_CID | withdraw PROPOSAL_CID | approve-access POOL_CID TRADER_PARTY';
const [action, contractId, party, ...extra] = process.argv.slice(2);
if (
  !contractId ||
  extra.length > 0 ||
  !(
    ((action === 'propose' || action === 'approve-access') && party) ||
    ((action === 'accept' || action === 'reject' || action === 'withdraw') && party === undefined)
  )
)
  throw new Error(USAGE);

const config = loadConfig(process.env);
const db = createDatabase(config.database, (error) => {
  console.warn('Idle PostgreSQL connection failed', error);
});
try {
  const pools = new PoolStore(db);
  const dvv = await pools.dvv();
  let identity = config.operator;
  if (action === 'propose' || action === 'withdraw') {
    const fixture = await fixtureParty(db, 'dvv');
    if (fixture.party !== dvv) throw new Error('DVV fixture differs from the venue authority');
    identity = {
      userId: fixture.userId,
      clientId: fixture.clientId,
      clientSecret: config.dvvClientSecret,
    };
  }
  const ledger = Ledger.service(
    new LedgerHttp(config.ledgerApiUrl),
    new ServiceCredentials(config.ledgerTokenUrl, identity),
  );
  const succession = new CantonOperatorSuccession(ledger, dvv);
  if (action === 'propose' && party) {
    const { value } = await succession.configuration(contractId);
    if (party === dvv || party === value.venueOperator) throw new Error('Choose a different successor');
    await pools.beginOperatorChange(contractId, value.venueOperator);
    console.log(`Operator proposal: ${await succession.propose(contractId, party)}`);
    console.log('Pool paused. The previous delegation has been revoked.');
  } else if (action === 'approve-access' && party) {
    console.log(`Approved access: ${await succession.approveAccess(contractId, party)}`);
  } else if (action === 'accept' || action === 'reject' || action === 'withdraw') {
    console.log(`Confirmed ${action}: ${await succession.decide(contractId, action)}`);
    console.log('The pool remains paused.');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await db.destroy();
}
