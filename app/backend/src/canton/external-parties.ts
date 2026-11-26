import type { LedgerCommonSchemas } from '@canton-network/wallet-sdk';
import type { PartyTopology } from '@canton-dex/shared';
import { isHostActive } from '@canton-dex/shared/topology';
import type { Caller } from '../iam/authentication.js';
import { dexIdentityProviderId, ledgerApiUrl } from '../platform/config.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import { ledgerForCaller, userRights, type LedgerApi } from './ledger.js';
import { packages } from './packages.js';
import { effectiveParty, signingIdentity, verifyEffectiveParty, verifyPreparedTopology } from './party-topology.js';
import { operatorLedger } from './pools.js';

/** Reads the fields of the participant's `JsCantonError` body, which the SDK rejects with. Thrown values are unverified. */
function cantonError(error: unknown): { code?: unknown; cause?: unknown; grpcCodeValue?: unknown } {
  return typeof error === 'object' && error !== null ? error : {};
}

/**
 * Creates a Ledger API user under the DEX issuer. Human accounts start with no rights and no party.
 * For the operator service it verifies any existing identity before granting the requested rights.
 */
export async function ensureDexLedgerUser(
  api: LedgerApi,
  userId: string,
  rights: LedgerCommonSchemas['Right'][] = [],
  primaryParty?: string,
): Promise<void> {
  let user: LedgerCommonSchemas['User'];
  let alreadyExisted = false;
  try {
    const identity = {
      id: userId,
      identityProviderId: dexIdentityProviderId,
      ...(primaryParty ? { primaryParty } : {}),
    };
    ({ user } = await api.post('/v2/users', { body: { user: identity, rights } }));
  } catch (error) {
    const { code } = cantonError(error);
    if (code !== 'USER_ALREADY_EXISTS' && code !== 6) throw error;
    ({ user } = await api.get('/v2/users/{user-id}', {
      path: { 'user-id': userId },
      query: { 'identity-provider-id': dexIdentityProviderId },
    }));
    alreadyExisted = true;
  }
  if (
    user.id !== userId ||
    user.identityProviderId !== dexIdentityProviderId ||
    user.isDeactivated === true ||
    (user.primaryParty || undefined) !== primaryParty
  ) {
    throw new Error('The Ledger API user does not match the active DEX identity');
  }
  if (alreadyExisted && rights.length) {
    await api.post('/v2/users/{user-id}/rights', {
      path: { 'user-id': userId },
      body: { userId, identityProviderId: dexIdentityProviderId, rights },
    });
  }
}

/** Parses an RFC 3339 UTC timestamp with up to nine fraction digits. */
function epochNanos(timestamp: string): bigint {
  const [, seconds, fraction = ''] = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(timestamp) ?? [];
  if (!seconds) throw new Error('Invalid package vetting timestamp');
  return BigInt(Date.parse(seconds + 'Z')) * 1_000_000n + BigInt(fraction.padEnd(9, '0'));
}

/** A lost allocation response surfaces as "already exists" on retry. */
function isPartyAlreadyAllocated(error: unknown): boolean {
  const { code, cause, grpcCodeValue } = cantonError(error);
  if (code === 'EXTERNAL_PARTY_ALREADY_EXISTS') return true;
  // Canton can wrap EXTERNAL_PARTY_ALREADY_EXISTS in INVALID_ARGUMENT or ALREADY_EXISTS.
  return (
    (grpcCodeValue === 3 || grpcCodeValue === 6) &&
    typeof cause === 'string' &&
    /\bEXTERNAL_PARTY_ALREADY_EXISTS\(\d+,[^)]*\):|\bParty \S+ already exists on synchronizer \S+$/.test(cause)
  );
}

/** Whether the trader is connected to the venue participant and it knows the party as a local one of the DEX identity provider. */
async function isLocalDexParty(traderLedger: LedgerApi, party: PartyTopology): Promise<boolean> {
  const [{ participantId }, { partyDetails }] = await Promise.all([
    traderLedger.get('/v2/parties/participant-id'),
    traderLedger.get('/v2/parties/{party}', {
      path: { party: party.partyId },
      query: { 'identity-provider-id': dexIdentityProviderId },
    }),
  ]);
  return (
    participantId === party.participantId &&
    partyDetails.some(
      (details) =>
        details.party === party.partyId &&
        details.isLocal === true &&
        details.identityProviderId === dexIdentityProviderId,
    )
  );
}

/** Whether the participant hosts the party with confirmation rights and has the DEX package vetted right now. */
async function isHostedAndVetted(traderLedger: LedgerApi, party: PartyTopology, dexId: string): Promise<boolean> {
  const [{ connectedSynchronizers = [] }, { packageStatus }, { vettedPackages = [] }] = await Promise.all([
    traderLedger.get('/v2/state/connected-synchronizers', {
      query: { party: party.partyId, identityProviderId: dexIdentityProviderId },
    }),
    traderLedger.get('/v2/packages/{package-id}/status', { path: { 'package-id': dexId } }),
    traderLedger.post('/v2/package-vetting/list', {
      body: {
        packageMetadataFilter: { packageIds: [dexId] },
        topologyStateFilter: { participantIds: [party.participantId], synchronizerIds: [party.synchronizerId] },
      },
    }),
  ]);
  const now = BigInt(Date.now()) * 1_000_000n;
  const mayConfirm = connectedSynchronizers.some(
    (synchronizer) =>
      synchronizer.synchronizerId === party.synchronizerId &&
      synchronizer.permission === 'PARTICIPANT_PERMISSION_CONFIRMATION',
  );
  const isVetted = vettedPackages.some(
    (vetting) =>
      vetting.participantId === party.participantId &&
      vetting.synchronizerId === party.synchronizerId &&
      vetting.packages.some(
        (vetted) =>
          vetted.packageId === dexId &&
          (!vetted.validFromInclusive || epochNanos(vetted.validFromInclusive) <= now) &&
          (!vetted.validUntilExclusive || now < epochNanos(vetted.validUntilExclusive)),
      ),
  );
  return mayConfirm && packageStatus === 'PACKAGE_STATUS_REGISTERED' && isVetted;
}

const unconfirmed = (detail: string) => new HttpError(503, detail, 'PARTY_ALLOCATION_UNCONFIRMED');

/** Registers a wallet-controlled party on the venue participant. Except for creating the user, every call uses the trader's own token. */
export const externalParties = {
  /** Creates the approved trader's Ledger API user, without rights, when they prepare their party. The operator service creates it. */
  async enableUser(trader: Caller): Promise<void> {
    await ensureDexLedgerUser(operatorLedger.api, trader.account.subject);
  },

  /** Returns the participant's exact topology transactions and multihash for the wallet's public key. */
  async prepare(trader: Caller, partyHint: string, publicKey: string): Promise<PartyTopology> {
    const signer = await signingIdentity(publicKey);
    const traderLedger = ledgerForCaller(ledgerApiUrl, trader.accessToken);
    const [{ participantId }, { connectedSynchronizers = [] }] = await Promise.all([
      traderLedger.get('/v2/parties/participant-id'),
      operatorLedger.api.get('/v2/state/connected-synchronizers', {
        query: { party: await operatorLedger.primaryParty() },
      }),
    ]);
    const [venueSynchronizer] = connectedSynchronizers;
    if (!venueSynchronizer || connectedSynchronizers.length !== 1)
      throw new Error('Expected exactly one venue synchronizer');
    const { synchronizerId } = venueSynchronizer;
    const expectedPartyId = `${partyHint}::${signer.fingerprint}`;
    if (await effectiveParty(expectedPartyId, synchronizerId)) {
      throw new HttpError(409, 'This party is already registered on the synchronizer', 'PARTY_ALREADY_EXISTS');
    }
    // The SDK's party.external.create accepts only raw Ed25519 keys; the Snap exports secp256k1 SPKI.
    const { partyId, publicKeyFingerprint, multiHash, topologyTransactions } = await traderLedger.post(
      '/v2/parties/external/generate-topology',
      {
        body: {
          synchronizer: synchronizerId,
          partyHint,
          publicKey: {
            format: 'CRYPTO_KEY_FORMAT_DER_X509_SUBJECT_PUBLIC_KEY_INFO',
            keyData: publicKey,
            keySpec:
              signer.algorithm === 'ED25519' ? 'SIGNING_KEY_SPEC_EC_CURVE25519' : 'SIGNING_KEY_SPEC_EC_SECP256K1',
          },
        },
      },
    );
    if (publicKeyFingerprint !== signer.fingerprint || partyId !== expectedPartyId)
      throw new Error('Unexpected generated party identity');
    const topology = {
      partyId,
      publicKey,
      publicKeyFingerprint,
      multiHash,
      topologyTransactions,
      participantId,
      synchronizerId,
    };
    await verifyPreparedTopology(topology, signer.algorithm);
    return topology;
  },

  /** Submits the stored topology and wallet signature. Canton grants actAs to the initiating trader. */
  async allocate(trader: Caller, party: PartyTopology, signature: string): Promise<void> {
    const signer = await signingIdentity(party.publicKey);
    if (signer.fingerprint !== party.publicKeyFingerprint)
      throw new Error('Stored topology fingerprint differs from its signing key');
    await verifyPreparedTopology(party, signer.algorithm);
    const isEd25519 = signer.algorithm === 'ED25519';
    try {
      const allocated = await ledgerForCaller(ledgerApiUrl, trader.accessToken).post('/v2/parties/external/allocate', {
        body: {
          synchronizer: party.synchronizerId,
          identityProviderId: dexIdentityProviderId,
          userId: trader.account.subject,
          waitForAllocation: true,
          onboardingTransactions: party.topologyTransactions.map((transaction) => ({ transaction })),
          multiHashSignatures: [
            {
              format: isEd25519 ? 'SIGNATURE_FORMAT_CONCAT' : 'SIGNATURE_FORMAT_DER',
              signature,
              signedBy: party.publicKeyFingerprint,
              signingAlgorithmSpec: isEd25519
                ? 'SIGNING_ALGORITHM_SPEC_ED25519'
                : 'SIGNING_ALGORITHM_SPEC_EC_DSA_SHA_256',
            },
          ],
        },
      });
      if (allocated.partyId !== party.partyId) throw new Error('Allocated party differs from the signed topology');
    } catch (error) {
      // The caller still has to confirm the effective mapping.
      if (isPartyAlreadyAllocated(error)) return;
      const { grpcCodeValue } = cantonError(error);
      if (grpcCodeValue === 3)
        throw new HttpError(400, 'Canton rejected the signed party topology', 'PARTY_ALLOCATION_REJECTED');
      if (grpcCodeValue === 7 || grpcCodeValue === 16) {
        throw new HttpError(
          403,
          'Canton rejected the trader’s registration authorization',
          'PARTY_ALLOCATION_REJECTED',
        );
      }
      throw error;
    }
  },

  /** Returns false for an absent party. A registered party awaits its rights and package vetting before binding. */
  async isRegistered(trader: Caller, party: PartyTopology): Promise<boolean> {
    const traderLedger = ledgerForCaller(ledgerApiUrl, trader.accessToken);
    const [mapping, rights] = await Promise.all([
      effectiveParty(party.partyId, party.synchronizerId),
      userRights(traderLedger, trader.account.subject),
    ]);
    if (rights.some(({ kind }) => kind && ('IdentityProviderAdmin' in kind || 'ParticipantAdmin' in kind)))
      throw new AccessDenied();
    const canActAs = rights.some(
      ({ kind }) => kind && 'CanActAs' in kind && kind.CanActAs.value.party === party.partyId,
    );
    if (!mapping && !canActAs) return false;
    if (mapping) verifyEffectiveParty(mapping, party);
    if (!mapping || !canActAs || !isHostActive(mapping))
      throw unconfirmed('The participant has not confirmed this user’s party assignment');
    const { dexId } = await packages();
    if (!(await isLocalDexParty(traderLedger, party))) {
      throw unconfirmed('The participant has not confirmed this party in the DEX identity provider');
    }
    if (!(await isHostedAndVetted(traderLedger, party, dexId))) {
      throw unconfirmed('The venue has not confirmed hosting permissions and DEX package vetting');
    }
    return true;
  },
};

export type ExternalParties = typeof externalParties;
