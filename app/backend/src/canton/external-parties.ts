import type { V3_6Provider as Ops } from '@canton-network/core-ledger-client-types';
import { requireRole, type Account } from '../iam/accounts.js';
import type { Caller } from '../iam/authentication.js';
import { signingIdentity } from '../onboarding/signatures.js';
import { dexIdentityProviderId, keycloakIssuer, ledgerApiUrl } from '../platform/config.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import { ledgerForCaller, text } from './ledger.js';
import { packages } from './packages.js';
import { effectiveParty, verifyEffectiveParty } from './party-topology.js';
import { operatorLedger } from './pools.js';
import { ensureDexLedgerUser, provisionerToken } from './users.js';

export interface PartyTopology {
  readonly partyId: string;
  readonly publicKey: string;
  readonly publicKeyFingerprint: string;
  readonly multiHash: string;
  readonly topologyTransactions: readonly string[];
  readonly participantId: string;
  readonly synchronizerId: string;
}

function provider(caller: Caller, role: Account['role']) {
  requireRole(caller.account, role);
  if (caller.account.issuer !== keycloakIssuer) throw new AccessDenied();
  return ledgerForCaller(ledgerApiUrl, caller.accessToken);
}

function instant(timestamp: string): bigint {
  const [, whole, fraction = ''] = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(timestamp) ?? [];
  if (!whole) throw new Error('Invalid package vetting timestamp');
  return BigInt(Date.parse(whole + 'Z')) * 1_000_000n + BigInt(fraction.padEnd(9, '0'));
}

function isPartyConflict(error: unknown): boolean {
  if (typeof error !== 'object' || !error || !('code' in error)) return false;
  if (error.code === 'EXTERNAL_PARTY_ALREADY_EXISTS') return true;
  if (!('grpcCodeValue' in error) || (error.grpcCodeValue !== 3 && error.grpcCodeValue !== 6) ||
    !('cause' in error) || typeof error.cause !== 'string') return false;
  // Canton 3.5 can wrap EXTERNAL_PARTY_ALREADY_EXISTS in INVALID_ARGUMENT.
  return /\bEXTERNAL_PARTY_ALREADY_EXISTS\(\d+,[^)]*\):|\bParty \S+ already exists on synchronizer \S+$/.test(error.cause);
}

async function hasPartyRight(client: ReturnType<typeof ledgerForCaller>, userId: string, partyId: string): Promise<boolean> {
  const { rights } = await client.request<Ops.GetV2UsersUserIdRights>({ method: 'ledgerApi', params: {
    resource: '/v2/users/{user-id}/rights', requestMethod: 'get', path: { 'user-id': userId },
  } });
  if (rights?.some(({ kind }) => kind && ('IdentityProviderAdmin' in kind || 'ParticipantAdmin' in kind))) {
    throw new AccessDenied();
  }
  return !!rights?.some(({ kind }) => kind && 'CanActAs' in kind && kind.CanActAs.value.party === partyId);
}

/** Registers a wallet-controlled party on the venue participant with the trader's own token. */
export class CantonExternalParties {
  /** Creates the approved trader's Ledger API user when they prepare their party. */
  async enableUser(trader: Account): Promise<void> {
    requireRole(trader, 'TRADER');
    if (trader.issuer !== keycloakIssuer) throw new AccessDenied();
    await ensureDexLedgerUser(ledgerForCaller(ledgerApiUrl, await provisionerToken()), trader.subject);
  }

  /** Returns the participant's exact topology transactions and multihash for the wallet's public key. */
  async prepare(trader: Caller, hint: string, publicKey: string): Promise<PartyTopology> {
    const key = signingIdentity(publicKey);
    const client = provider(trader, 'TRADER');
    const venueParty = await operatorLedger.primaryParty();
    const [participant, venue] = await Promise.all([
      client.request<Ops.GetV2PartiesParticipantId>({ method: 'ledgerApi', params: {
        resource: '/v2/parties/participant-id', requestMethod: 'get',
      } }),
      operatorLedger.provider.request<Ops.GetV2StateConnectedSynchronizers>({ method: 'ledgerApi', params: {
        resource: '/v2/state/connected-synchronizers', requestMethod: 'get', query: { party: venueParty },
      } }),
    ]);
    const connected = venue.connectedSynchronizers ?? [];
    if (connected.length !== 1) throw new Error('Expected exactly one venue synchronizer');
    const synchronizerId = text(connected[0]?.synchronizerId);
    const expectedParty = `${hint}::${key.fingerprint}`;
    if (await effectiveParty(expectedParty, synchronizerId)) {
      throw new HttpError(409, 'This party is already registered on the synchronizer', 'PARTY_ALREADY_EXISTS');
    }
    // SDK 1.7's party.external.create fixes the key format to raw Ed25519. The
    // provider also accepts the Snap's secp256k1 SPKI and keeps allocation scoped to this user.
    const generated = await client.request<Ops.PostV2PartiesExternalGenerateTopology>({ method: 'ledgerApi', params: {
      resource: '/v2/parties/external/generate-topology', requestMethod: 'post', body: {
        synchronizer: synchronizerId, partyHint: hint, publicKey: {
          format: 'CRYPTO_KEY_FORMAT_DER_X509_SUBJECT_PUBLIC_KEY_INFO', keyData: publicKey,
          keySpec: key.algorithm === 'ED25519' ? 'SIGNING_KEY_SPEC_EC_CURVE25519' : 'SIGNING_KEY_SPEC_EC_SECP256K1',
        },
      },
    } });
    const { partyId, publicKeyFingerprint, topologyTransactions } = generated;
    const hash = Buffer.from(generated.multiHash, 'base64');
    if (publicKeyFingerprint !== key.fingerprint || partyId !== expectedParty || hash.length !== 34 || hash[0] !== 0x12 ||
      hash[1] !== 0x20 || !topologyTransactions.length) {
      throw new Error('Invalid generated external topology');
    }
    return {
      partyId, publicKey, publicKeyFingerprint, multiHash: hash.toString('base64'), topologyTransactions,
      participantId: text(participant.participantId), synchronizerId,
    };
  }

  /** Submits the stored topology and wallet signature. Canton grants actAs to the initiating trader. */
  async allocate(trader: Caller, party: PartyTopology, signature: string): Promise<void> {
    const client = provider(trader, 'TRADER');
    const key = signingIdentity(party.publicKey);
    if (key.fingerprint !== party.publicKeyFingerprint) throw new Error('Stored topology fingerprint differs from its signing key');
    const ed25519 = key.algorithm === 'ED25519';
    try {
      const result = await client.request<Ops.PostV2PartiesExternalAllocate>({ method: 'ledgerApi', params: {
        resource: '/v2/parties/external/allocate', requestMethod: 'post', body: {
          synchronizer: party.synchronizerId, identityProviderId: dexIdentityProviderId, userId: trader.account.subject,
          waitForAllocation: true, onboardingTransactions: party.topologyTransactions.map((transaction) => ({ transaction })),
          multiHashSignatures: [{
            format: ed25519 ? 'SIGNATURE_FORMAT_CONCAT' : 'SIGNATURE_FORMAT_DER', signature,
            signedBy: party.publicKeyFingerprint,
            signingAlgorithmSpec: ed25519 ? 'SIGNING_ALGORITHM_SPEC_ED25519' : 'SIGNING_ALGORITHM_SPEC_EC_DSA_SHA_256',
          }],
        },
      } });
      if (result.partyId !== party.partyId) throw new Error('Allocated party differs from the signed topology');
    } catch (error) {
      // A lost response can surface as a conflict. The caller still has to confirm the effective mapping.
      if (isPartyConflict(error)) return;
      if (typeof error === 'object' && error && 'grpcCodeValue' in error) {
        if (error.grpcCodeValue === 3) {
          throw new HttpError(400, 'Canton rejected the signed party topology', 'PARTY_ALLOCATION_REJECTED');
        }
        if (error.grpcCodeValue === 7 || error.grpcCodeValue === 16) {
          throw new HttpError(403, 'Canton rejected the trader’s registration authorization', 'PARTY_ALLOCATION_REJECTED');
        }
      }
      throw error;
    }
  }

  /** Returns false for an absent party. A registered party awaits its rights and package vetting before binding. */
  async confirmed(trader: Caller, party: PartyTopology): Promise<boolean> {
    const client = provider(trader, 'TRADER');
    const [mapping, canActAs] = await Promise.all([
      effectiveParty(party.partyId, party.synchronizerId), hasPartyRight(client, trader.account.subject, party.partyId),
    ]);
    if (!mapping && !canActAs) return false;
    if (mapping) verifyEffectiveParty(mapping, party);
    if (!mapping || !canActAs || mapping.participants[0]?.onboarding) {
      throw new HttpError(503, 'The participant has not confirmed this user’s party assignment', 'PARTY_ALLOCATION_UNCONFIRMED');
    }
    const { dexId } = await packages();
    const [participant, details] = await Promise.all([
      client.request<Ops.GetV2PartiesParticipantId>({ method: 'ledgerApi', params: {
        resource: '/v2/parties/participant-id', requestMethod: 'get',
      } }),
      client.request<Ops.GetV2PartiesParty>({ method: 'ledgerApi', params: {
        resource: '/v2/parties/{party}', requestMethod: 'get', path: { party: party.partyId },
        query: { 'identity-provider-id': dexIdentityProviderId },
      } }),
    ]);
    if (participant.participantId !== party.participantId ||
      !details.partyDetails.some((p) => p.party === party.partyId && p.isLocal === true && p.identityProviderId === dexIdentityProviderId)) {
      throw new HttpError(503, 'The participant has not confirmed this party in the DEX identity provider', 'PARTY_ALLOCATION_UNCONFIRMED');
    }
    const [host, status, vetted] = await Promise.all([
      client.request<Ops.GetV2StateConnectedSynchronizers>({ method: 'ledgerApi', params: {
        resource: '/v2/state/connected-synchronizers', requestMethod: 'get',
        query: { party: party.partyId, identityProviderId: dexIdentityProviderId },
      } }),
      client.request<Ops.GetV2PackagesPackageIdStatus>({ method: 'ledgerApi', params: {
        resource: '/v2/packages/{package-id}/status', requestMethod: 'get', path: { 'package-id': dexId },
      } }),
      client.request<Ops.PostV2PackageVettingList>({ method: 'ledgerApi', params: {
        resource: '/v2/package-vetting/list', requestMethod: 'post', body: {
          packageMetadataFilter: { packageIds: [dexId] },
          topologyStateFilter: { participantIds: [party.participantId], synchronizerIds: [party.synchronizerId] },
        },
      } }),
    ]);
    const now = BigInt(Date.now()) * 1_000_000n;
    const hasPermission = host.connectedSynchronizers?.some((s) =>
      s.synchronizerId === party.synchronizerId && s.permission === 'PARTICIPANT_PERMISSION_CONFIRMATION');
    const isVetted = vetted.vettedPackages?.some((v) => v.participantId === party.participantId && v.synchronizerId === party.synchronizerId &&
        v.packages.some((p) => p.packageId === dexId && (!p.validFromInclusive || instant(p.validFromInclusive) <= now) &&
          (!p.validUntilExclusive || now < instant(p.validUntilExclusive))));
    if (!hasPermission || status.packageStatus !== 'PACKAGE_STATUS_REGISTERED' || !isVetted) {
      throw new HttpError(503, 'The venue has not confirmed hosting permissions and DEX package vetting', 'PARTY_ALLOCATION_UNCONFIRMED');
    }
    return true;
  }
}
