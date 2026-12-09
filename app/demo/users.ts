import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createPingArguments } from '@canton-dex/shared';
import { loadParticipantId } from '../backend/src/canton/external-parties.js';
import type { Ledger } from '../backend/src/canton/ledger.js';
import { ensureDexLedgerUser } from '../backend/src/iam/ledger-user.js';
import { findOrCreateAccount } from '../backend/src/iam/store.js';
import { onboardingLedger } from '../backend/src/onboarding/onboarding-ledger.js';
import * as store from '../backend/src/onboarding/store.js';
import { retryIssuance } from '../backend/src/onboarding/workflow.js';
import { dexIdentityProviderId, keycloakIssuer, requireEnv } from '../backend/src/platform/config.js';
import type { Db } from '../backend/src/platform/database.js';
import { loadVenueSynchronizer } from '../backend/src/venue/pools.js';
import { ensureDemoLogin, type keycloakAdmin } from './identities.js';

interface DemoUsers {
  db: Db;
  administrator: Ledger;
  seeder: Ledger;
  admin: Awaited<ReturnType<typeof keycloakAdmin>>;
  operator: string;
  grantSeederRights: (parties: string[]) => Promise<void>;
}

async function ensureDemoParty(administrator: Ledger, synchronizerId: string, partyHint: string, subject: string) {
  const namespace = (await loadParticipantId(administrator.api)).split('::').at(-1);
  if (!namespace) throw new Error('Missing participant namespace');
  const partyId = `${partyHint}::${namespace}`;
  const identityProviderId = dexIdentityProviderId;
  const owner = 'canton-dex.localnet/demo-trader';
  const query = { 'identity-provider-id': identityProviderId, 'filter-party': partyId };
  const localMetadata = { annotations: { [owner]: subject } };
  const { partyDetails } = await administrator.api.get('/v2/parties', { query });
  const body = { partyIdHint: partyHint, identityProviderId, synchronizerId, localMetadata };
  const party =
    partyDetails.find(({ party }) => party === partyId) ??
    (await administrator.api.post('/v2/parties', { body })).partyDetails;
  if (
    party.party !== partyId ||
    !party.isLocal ||
    party.identityProviderId !== identityProviderId ||
    party.localMetadata?.annotations?.[owner] !== subject
  )
    throw new Error(`Expected a local demo party for ${partyHint}`);
  return partyId;
}

async function linkDemoParty(
  { db, administrator, seeder, operator, grantSeederRights }: DemoUsers,
  onboarding: store.OnboardingRow,
  subject: string,
  partyHint: string,
) {
  const synchronizerId = await loadVenueSynchronizer(operator);
  const partyId = await ensureDemoParty(administrator, synchronizerId, partyHint, subject);
  await ensureDexLedgerUser(administrator.api, subject, {
    primaryParty: partyId,
    rights: [{ kind: { CanActAs: { value: { party: partyId } } } }],
  });
  // An interrupted demo setup starts a fresh proof.
  const { beginOffset } = await onboardingLedger.loadPingContext();
  const pending = await store.savePartyProof(db, onboarding, {
    path: 'linked',
    proof: { partyId, operator, synchronizerId, beginOffset },
  });
  const proof = pending && store.parseChallenge(pending);
  if (!pending || !proof) throw new Error(`Missing demo party proof for ${partyHint}`);
  await grantSeederRights([partyId]);
  const ping = {
    templateId: onboardingLedger.pingTemplateId,
    createArguments: createPingArguments(partyId, operator, proof.nonce),
  };
  await seeder.submit([partyId], [], [{ CreateCommand: ping }], { commandId: proof.preparationId });
  if (!(await onboardingLedger.hasPing(proof))) throw new Error(`Demo party proof was not observed for ${partyHint}`);
  if (!(await store.markPartyVerified(db, pending))) throw new Error(`Could not verify demo party ${partyHint}`);
}

/** Approves, links and grants the demo trader for the pools, and returns its verified party. */
export async function onboardDemoUser(
  demo: DemoUsers,
  username: string,
  poolIds: readonly string[],
  password = username,
): Promise<string> {
  const { db, admin } = demo;
  const subject = createHash('sha256').update(`canton-dex/demo/trader/${username}`).digest('hex').slice(0, 32);
  const name = { firstName: username, lastName: 'Demo' };
  await ensureDemoLogin(
    admin,
    { id: subject, username, email: `${username}@example.test`, ...name, emailVerified: true },
    password,
  );
  const account = await findOrCreateAccount(db, keycloakIssuer, subject, username);
  if (account.role !== 'TRADER') throw new Error(`Expected ${username} to be a demo trader`);
  const document = {
    id: randomUUID(),
    category: 'IDENTITY',
    fileName: 'demo.pdf',
    mediaType: 'application/pdf',
    sizeBytes: 0,
    simulated: true,
  } as const;
  let onboarding =
    (await store.selectOwnOnboarding(db, account.id).executeTakeFirst()) ??
    (await store.insertOnboarding(db, account.id, {
      legalName: `${username} Demo`,
      countryCode: 'AR',
      documents: [document],
    }));
  if (!onboarding) throw new Error(`Could not create the demo onboarding for ${username}`);

  const operatorAccount = await findOrCreateAccount(
    db,
    keycloakIssuer,
    requireEnv('DEX_DEMO_OPERATOR_SUBJECT'),
    'operator',
  );
  const partyHint = `dex_${username}`;
  const approvedPoolIds = poolIds.toSorted();
  if (!onboarding.review_decision) {
    const approved = await store.saveReview(db, onboarding.id, operatorAccount.id, {
      decision: 'APPROVED',
      approvedPoolIds,
      partyHint,
    });
    if (!approved) throw new Error(`Could not approve demo trader ${username}`);
    onboarding = approved;
  }
  if (
    onboarding.review_decision !== 'APPROVED' ||
    onboarding.reviewed_by !== operatorAccount.id ||
    onboarding.party_hint !== partyHint ||
    !isDeepStrictEqual(onboarding.approved_pools, approvedPoolIds)
  )
    throw new Error(`Unexpected approval for demo trader ${username}`);
  if (onboarding.party_status !== 'CONFIRMED') await linkDemoParty(demo, onboarding, subject, partyHint);
  const result = await retryIssuance({ db, ledger: onboardingLedger, log: console }, onboarding.id, { account });
  const grantedPoolIds = result.ledgerSteps.map(({ poolId }) => poolId).toSorted();
  if (result.status !== 'COMPLETED' || !isDeepStrictEqual(grantedPoolIds, approvedPoolIds))
    throw new Error(
      `Demo trader ${username} is ${result.status} with grants for [${grantedPoolIds.join(', ')}], expected [${approvedPoolIds.join(', ')}]`,
    );
  const verified = await store.selectOwnOnboarding(db, account.id).executeTakeFirst();
  const partyId = verified && store.getVerifiedPartyId(verified);
  if (!partyId) throw new Error(`Demo trader ${username} has no verified party`);
  return partyId;
}
