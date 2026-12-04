import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createPingArguments } from '@canton-dex/shared';
import { loadParticipantId } from '../backend/src/canton/external-parties.js';
import type { Ledger } from '../backend/src/canton/ledger.js';
import { ensureDexLedgerUser } from '../backend/src/iam/ledger-user.js';
import { findOrCreateAccount } from '../backend/src/iam/store.js';
import { onboardingLedger } from '../backend/src/onboarding/onboarding-ledger.js';
import * as onboarding from '../backend/src/onboarding/store.js';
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
  application: onboarding.OnboardingRow,
  subject: string,
  partyHint: string,
) {
  const synchronizerId = await loadVenueSynchronizer(operator);
  const partyId = await ensureDemoParty(administrator, synchronizerId, partyHint, subject);
  await ensureDexLedgerUser(administrator.api, subject, {
    primaryParty: partyId,
    rights: [{ kind: { CanActAs: { value: { party: partyId } } } }],
  });
  // An interrupted demo setup starts a fresh proof. Pool access is issued only after confirmation.
  const { beginOffset } = await onboardingLedger.loadPingContext();
  const pending = await onboarding.savePartyProof(db, application, {
    path: 'linked',
    proof: { partyId, operator, synchronizerId, beginOffset },
  });
  const proof = pending && onboarding.parseChallenge(pending);
  if (!pending || !proof) throw new Error(`Missing demo party proof for ${partyHint}`);
  await grantSeederRights([partyId]);
  const ping = {
    templateId: onboardingLedger.pingTemplateId,
    createArguments: createPingArguments(partyId, operator, proof.nonce),
  };
  await seeder.submit([partyId], [], [{ CreateCommand: ping }], { commandId: proof.preparationId });
  if (!(await onboardingLedger.hasPing(proof))) throw new Error(`Demo party proof was not observed for ${partyHint}`);
  const confirmed = await onboarding.markPartyVerified(db, pending);
  if (!confirmed) throw new Error(`Could not confirm demo party ${partyHint}`);
  return confirmed;
}

export async function onboardDemoUser(demo: DemoUsers, username: string, poolIds: string[], password = username) {
  if (!poolIds.length) return;

  const { db, admin, operator } = demo;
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
  let application =
    (await onboarding.selectOwnOnboarding(db, account.id).executeTakeFirst()) ??
    (await onboarding.insertOnboarding(db, account.id, {
      legalName: `${username} Demo`,
      countryCode: 'AR',
      documents: [document],
    }));
  if (!application) throw new Error(`Could not create the demo application for ${username}`);
  if (application.ledger_steps) return;

  const operatorAccount = await findOrCreateAccount(
    db,
    keycloakIssuer,
    requireEnv('DEX_DEMO_OPERATOR_SUBJECT'),
    'operator',
  );
  const partyHint = `dex_${username}`;
  const approvedPoolIds = poolIds.toSorted();
  if (!application.review_decision) {
    const approved = await onboarding.saveReview(db, application.id, operatorAccount.id, {
      decision: 'APPROVED',
      approvedPoolIds,
      partyHint,
    });
    if (!approved) throw new Error(`Could not approve demo trader ${username}`);
    application = approved;
  }
  if (
    application.review_decision !== 'APPROVED' ||
    application.reviewed_by !== operatorAccount.id ||
    application.party_hint !== partyHint ||
    !isDeepStrictEqual(application.approved_pools, approvedPoolIds)
  )
    throw new Error(`Unexpected approval for demo trader ${username}`);
  if (application.party_status !== 'CONFIRMED') {
    application = await linkDemoParty(demo, application, subject, partyHint);
  }
  if (!application.issuance_command_id) {
    const claimed = await onboarding.claimIssuance(db, application, await onboardingLedger.loadLedgerEnd());
    if (!claimed) throw new Error(`Could not reserve pool access issuance for ${username}`);
    application = claimed;
  }
  const commandId = application.issuance_command_id;
  const beginOffset = Number(application.issuance_begin_offset);
  const partyId = onboarding.getVerifiedPartyId(application);
  if (!commandId || !partyId || application.issuance_begin_offset === null) {
    throw new Error(`Incomplete demo issuance for ${username}`);
  }
  const claim = onboarding.createIssuanceClaim(db, application.id, commandId, beginOffset);
  const issuance = await onboardingLedger.issue(
    { commandId, beginOffset, operator, trader: partyId, poolIds: application.approved_pools },
    claim.saveCheckedOffset,
  );
  await claim.saveSteps(issuance.grants.map((grant) => ({ ...grant, commandId, updateId: issuance.updateId })));
}
