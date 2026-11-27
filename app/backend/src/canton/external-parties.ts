import type { PartyTopology } from '@canton-dex/shared';
import type { LedgerCommonSchemas } from '@canton-network/wallet-sdk';
import { verifyPreparedTopology, type SigningAlgorithm } from '@canton-dex/shared/topology';
import type { LedgerApi } from './ledger.js';
import { signingIdentity } from './party-topology.js';

/** Reads the fields of the participant's `JsCantonError` body, which the SDK rejects with. Thrown values are unverified. */
function cantonError(error: unknown): { code?: unknown; cause?: unknown; grpcCodeValue?: unknown } {
  return typeof error === 'object' && error !== null ? error : {};
}

/** Returns false if the participant's user does not match the requested active identity. */
export async function ensureActiveLedgerUser(
  api: LedgerApi,
  userId: string,
  identityProviderId: string,
  rights: LedgerCommonSchemas['Right'][],
  primaryParty?: string,
): Promise<boolean> {
  let user: LedgerCommonSchemas['User'];
  let alreadyExisted = false;
  try {
    const identity = {
      id: userId,
      identityProviderId,
      ...(primaryParty ? { primaryParty } : {}),
    };
    ({ user } = await api.post('/v2/users', { body: { user: identity, rights } }));
  } catch (error) {
    const { code } = cantonError(error);
    if (code !== 'USER_ALREADY_EXISTS' && code !== 6) throw error;
    ({ user } = await api.get('/v2/users/{user-id}', {
      path: { 'user-id': userId },
      query: { 'identity-provider-id': identityProviderId },
    }));
    alreadyExisted = true;
  }
  if (
    user.id !== userId ||
    user.identityProviderId !== identityProviderId ||
    user.isDeactivated === true ||
    (user.primaryParty || undefined) !== primaryParty
  ) {
    return false;
  }
  if (alreadyExisted && rights.length) {
    await api.post('/v2/users/{user-id}/rights', {
      path: { 'user-id': userId },
      body: { userId, identityProviderId, rights },
    });
  }
  return true;
}

/** Parses an RFC 3339 UTC timestamp with up to nine fraction digits. */
function epochNanos(timestamp: string): bigint {
  const [, seconds, fraction = ''] = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(timestamp) ?? [];
  if (!seconds) throw new Error('Invalid package vetting timestamp');
  return BigInt(Date.parse(seconds + 'Z')) * 1_000_000n + BigInt(fraction.padEnd(9, '0'));
}

/** A lost allocation response surfaces as "already exists" on retry. Other participant errors may be definitive. */
export function allocationFailure(error: unknown) {
  const { code, cause, grpcCodeValue } = cantonError(error);
  // Canton can wrap EXTERNAL_PARTY_ALREADY_EXISTS in INVALID_ARGUMENT or ALREADY_EXISTS.
  if (
    code === 'EXTERNAL_PARTY_ALREADY_EXISTS' ||
    ((grpcCodeValue === 3 || grpcCodeValue === 6) &&
      typeof cause === 'string' &&
      /\bEXTERNAL_PARTY_ALREADY_EXISTS\(\d+,[^)]*\):|\bParty \S+ already exists on synchronizer \S+$/.test(cause))
  )
    return 'already-allocated';
  if (grpcCodeValue === 3) return 'invalid-argument';
  if (grpcCodeValue === 7 || grpcCodeValue === 16) return 'unauthorized';
  return undefined;
}

export async function participantId(api: LedgerApi): Promise<string> {
  return (await api.get('/v2/parties/participant-id')).participantId;
}

export async function connectedSynchronizers(api: LedgerApi, query: { party: string; identityProviderId?: string }) {
  const { connectedSynchronizers = [] } = await api.get('/v2/state/connected-synchronizers', { query });
  return connectedSynchronizers;
}

/** Checks the participant and the local party record within the supplied identity provider. */
export async function isLocalParty(
  api: LedgerApi,
  party: Pick<PartyTopology, 'partyId' | 'participantId'>,
  identityProviderId: string,
): Promise<boolean> {
  const [host, { partyDetails }] = await Promise.all([
    participantId(api),
    api.get('/v2/parties/{party}', {
      path: { party: party.partyId },
      query: { 'identity-provider-id': identityProviderId },
    }),
  ]);
  return (
    host === party.participantId &&
    partyDetails.some(
      (details) =>
        details.party === party.partyId &&
        details.isLocal === true &&
        details.identityProviderId === identityProviderId,
    )
  );
}

/** Reads the party's hosting permission and the package's registration and vetting at the current time. */
export async function isHostedAndVetted(
  api: LedgerApi,
  party: Pick<PartyTopology, 'partyId' | 'participantId' | 'synchronizerId'>,
  identityProviderId: string,
  packageId: string,
) {
  const [synchronizers, { packageStatus }, { vettedPackages = [] }] = await Promise.all([
    connectedSynchronizers(api, { party: party.partyId, identityProviderId }),
    api.get('/v2/packages/{package-id}/status', { path: { 'package-id': packageId } }),
    api.post('/v2/package-vetting/list', {
      body: {
        packageMetadataFilter: { packageIds: [packageId] },
        topologyStateFilter: { participantIds: [party.participantId], synchronizerIds: [party.synchronizerId] },
      },
    }),
  ]);
  const now = BigInt(Date.now()) * 1_000_000n;
  const mayConfirm = synchronizers.some(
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
          vetted.packageId === packageId &&
          (!vetted.validFromInclusive || epochNanos(vetted.validFromInclusive) <= now) &&
          (!vetted.validUntilExclusive || now < epochNanos(vetted.validUntilExclusive)),
      ),
  );
  return mayConfirm && packageStatus === 'PACKAGE_STATUS_REGISTERED' && isVetted;
}

/** Generates and checks the participant's topology for this party identity and host. */
export async function generatePartyTopology(
  api: LedgerApi,
  partyHint: string,
  algorithm: SigningAlgorithm,
  expected: Omit<PartyTopology, 'multiHash' | 'topologyTransactions'>,
): Promise<PartyTopology> {
  const { publicKey, participantId, synchronizerId } = expected;
  // The SDK's party.external.create accepts only raw Ed25519 keys; the Snap exports secp256k1 SPKI.
  const { partyId, publicKeyFingerprint, multiHash, topologyTransactions } = await api.post(
    '/v2/parties/external/generate-topology',
    {
      body: {
        synchronizer: synchronizerId,
        partyHint,
        publicKey: {
          format: 'CRYPTO_KEY_FORMAT_DER_X509_SUBJECT_PUBLIC_KEY_INFO',
          keyData: publicKey,
          keySpec: algorithm === 'ED25519' ? 'SIGNING_KEY_SPEC_EC_CURVE25519' : 'SIGNING_KEY_SPEC_EC_SECP256K1',
        },
      },
    },
  );
  if (publicKeyFingerprint !== expected.publicKeyFingerprint || partyId !== expected.partyId)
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
  await verifyPreparedTopology(topology, algorithm);
  return topology;
}

/** Verifies the stored identity before connecting and submitting the signed topology for the specified user. */
export async function allocateExternalParty(
  connect: () => LedgerApi,
  party: PartyTopology,
  signature: string,
  userId: string,
  identityProviderId: string,
): Promise<void> {
  const signer = await signingIdentity(party.publicKey);
  if (signer.fingerprint !== party.publicKeyFingerprint)
    throw new Error('Stored topology fingerprint differs from its signing key');
  await verifyPreparedTopology(party, signer.algorithm);
  const isEd25519 = signer.algorithm === 'ED25519';
  const allocated = await connect().post('/v2/parties/external/allocate', {
    body: {
      synchronizer: party.synchronizerId,
      identityProviderId,
      userId,
      waitForAllocation: true,
      onboardingTransactions: party.topologyTransactions.map((transaction) => ({ transaction })),
      multiHashSignatures: [
        {
          format: isEd25519 ? 'SIGNATURE_FORMAT_CONCAT' : 'SIGNATURE_FORMAT_DER',
          signature,
          signedBy: party.publicKeyFingerprint,
          signingAlgorithmSpec: isEd25519 ? 'SIGNING_ALGORITHM_SPEC_ED25519' : 'SIGNING_ALGORITHM_SPEC_EC_DSA_SHA_256',
        },
      ],
    },
  });
  if (allocated.partyId !== party.partyId) throw new Error('Allocated party differs from the signed topology');
}
