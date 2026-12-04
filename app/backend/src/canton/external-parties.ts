import { status } from '@grpc/grpc-js';
import type { PartyTopology } from '@canton-dex/shared';
import { verifyPreparedTopology, type SigningAlgorithm } from '@canton-dex/shared/topology';
import { parseEpochNanos, isPackageRegistered, type LedgerApi } from './ledger.js';
import { toLedgerSignature, computeSigningIdentity } from './party-topology.js';

/** SDK calls can reject with a Canton error body. Each field still needs a type or value check. */
function parseCantonError(error: unknown): { code?: unknown; cause?: unknown; grpcCodeValue?: unknown } {
  return typeof error === 'object' && error !== null ? error : {};
}

/**
 * Classifies known allocation errors. A retry can report an existing party after a lost response.
 * Returns `undefined` when the error leaves the outcome unknown.
 */
export function classifyAllocationFailure(error: unknown) {
  const { code, cause, grpcCodeValue } = parseCantonError(error);
  // Canton can wrap EXTERNAL_PARTY_ALREADY_EXISTS in INVALID_ARGUMENT or ALREADY_EXISTS.
  if (
    code === 'EXTERNAL_PARTY_ALREADY_EXISTS' ||
    ((grpcCodeValue === status.INVALID_ARGUMENT || grpcCodeValue === status.ALREADY_EXISTS) &&
      code !== undefined &&
      typeof cause === 'string' &&
      /\bEXTERNAL_PARTY_ALREADY_EXISTS\(\d+,[^)]*\):|\bParty \S+ already exists on synchronizer \S+$/.test(cause))
  )
    return 'already-allocated';
  if (grpcCodeValue === status.INVALID_ARGUMENT) return 'invalid-argument';
  if (
    grpcCodeValue === status.PERMISSION_DENIED &&
    typeof cause === 'string' &&
    /\bUser quota of party allocations exhausted\b/i.test(cause)
  )
    return 'allocation-limit';
  if (grpcCodeValue === status.PERMISSION_DENIED) return 'unauthorized';
  if (grpcCodeValue === status.UNAUTHENTICATED) return 'unauthenticated';
  return undefined;
}

/** Identifies the participant serving this Ledger API connection. */
export async function loadParticipantId(api: LedgerApi): Promise<string> {
  return (await api.get('/v2/parties/participant-id')).participantId;
}

/** Checks the participant and the local party record within the supplied identity provider. */
export async function isLocalParty(
  api: LedgerApi,
  party: Pick<PartyTopology, 'partyId' | 'participantId'>,
  identityProviderId: string,
): Promise<boolean> {
  const [host, { partyDetails }] = await Promise.all([
    loadParticipantId(api),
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

/** Lists the requested package IDs that lack current vetting on this participant and synchronizer. */
export async function listMissingVettedPackages(
  api: LedgerApi,
  participantId: string,
  synchronizerId: string,
  packageIds: readonly string[],
): Promise<string[]> {
  const missing = new Set(packageIds);
  const now = BigInt(Date.now()) * 1_000_000n;
  const seen = new Set<string>();
  let pageToken = '';
  do {
    const page = await api.post('/v2/package-vetting/list', {
      body: {
        packageMetadataFilter: { packageIds: [...packageIds] },
        topologyStateFilter: { participantIds: [participantId], synchronizerIds: [synchronizerId] },
        ...(pageToken ? { pageToken } : {}),
      },
    });
    for (const vetting of page.vettedPackages ?? []) {
      if (vetting.participantId !== participantId || vetting.synchronizerId !== synchronizerId) continue;
      for (const { packageId, validFromInclusive, validUntilExclusive } of vetting.packages) {
        if (
          (!validFromInclusive || parseEpochNanos(validFromInclusive) <= now) &&
          (!validUntilExclusive || now < parseEpochNanos(validUntilExclusive))
        )
          missing.delete(packageId);
      }
    }
    pageToken = page.nextPageToken ?? '';
    if (pageToken && seen.has(pageToken)) throw new Error('The participant repeated a package vetting page token');
    seen.add(pageToken);
  } while (pageToken && missing.size);
  return [...missing];
}

/**
 * Checks that the participant can confirm for the party on this synchronizer.
 * The package must be registered and have current vetting there.
 */
export async function isHostedAndVetted(
  api: LedgerApi,
  party: Pick<PartyTopology, 'partyId' | 'participantId' | 'synchronizerId'>,
  identityProviderId: string,
  packageId: string,
) {
  const [synchronizers, registered, missing] = await Promise.all([
    api.listConnectedSynchronizers({ party: party.partyId, identityProviderId }),
    isPackageRegistered(api, packageId),
    listMissingVettedPackages(api, party.participantId, party.synchronizerId, [packageId]),
  ]);
  const mayConfirm = synchronizers.some(
    (synchronizer) =>
      synchronizer.synchronizerId === party.synchronizerId &&
      synchronizer.permission === 'PARTICIPANT_PERMISSION_CONFIRMATION',
  );
  return mayConfirm && registered && missing.length === 0;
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

/**
 * Rechecks the stored topology before submitting it with the wallet's signature. Waits for
 * allocation and checks that the participant returned the expected party ID.
 */
export async function allocateExternalParty(
  connect: () => LedgerApi,
  party: PartyTopology,
  signature: string,
  userId: string,
  identityProviderId: string,
): Promise<void> {
  const signer = await computeSigningIdentity(party.publicKey);
  if (signer.fingerprint !== party.publicKeyFingerprint)
    throw new Error('Stored topology fingerprint differs from its signing key');
  await verifyPreparedTopology(party, signer.algorithm);
  const allocated = await connect().post('/v2/parties/external/allocate', {
    body: {
      synchronizer: party.synchronizerId,
      identityProviderId,
      userId,
      waitForAllocation: true,
      onboardingTransactions: party.topologyTransactions.map((transaction) => ({ transaction })),
      multiHashSignatures: [toLedgerSignature(signer.algorithm, signature, party.publicKeyFingerprint)],
    },
  });
  if (allocated.partyId !== party.partyId) throw new Error('Allocated party differs from the signed topology');
}
