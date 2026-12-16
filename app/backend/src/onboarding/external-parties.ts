import type { PartyTopology } from '@canton-dex/shared';
import { formatExternalPartyId, isHostActive } from '@canton-dex/shared/topology';
import {
  allocateExternalParty,
  classifyAllocationFailure,
  generatePartyTopology,
  isLocalParty,
  loadParticipantId,
  isHostedAndVetted,
} from '../canton/external-parties.js';
import { createLedgerForCaller, listUserRights } from '../canton/ledger.js';
import { computeSigningIdentity } from '../canton/party-topology.js';
import { ensureDexLedgerUser } from '../iam/ledger-user.js';
import type { Caller } from '../iam/authentication.js';
import { dexIdentityProviderId, ledgerApiUrl } from '../platform/config.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import { loadSynchronizerId, operatorLedger } from '../venue/pools.js';
import { loadPackages } from '../venue/packages.js';
import { loadEffectiveParty, throwTopologyError, verifyEffectiveParty } from './party-topology.js';

const createUnconfirmedError = (detail: string) => new HttpError(503, detail, 'PARTY_ALLOCATION_UNCONFIRMED');

/** The HTTP error for each way Canton refuses an allocation before it sees the signature. */
const allocationRefusals = {
  'invalid-argument': [400, 'Canton rejected the signed party topology', 'PARTY_ALLOCATION_REJECTED'],
  'allocation-limit': [403, 'The account has reached its party allocation limit', 'PARTY_ALLOCATION_LIMIT'],
  unauthenticated: [401, 'Canton could not authenticate this session', 'PARTY_SESSION_EXPIRED'],
  unauthorized: [403, 'Canton rejected the trader’s registration authorization', 'PARTY_ALLOCATION_DENIED'],
} as const;

/**
 * Registers wallet-controlled parties on the venue participant and the configured synchronizer. The operator
 * provisions users. The trader's token authorizes topology generation and allocation.
 */
export const externalParties = {
  /** Creates or verifies the trader's Ledger API user without granting any rights. */
  enableUser(trader: Caller, options?: { preservePrimaryParty: true }): Promise<void> {
    return ensureDexLedgerUser(operatorLedger.api, trader.account.subject, options);
  },

  /** Returns the participant's exact topology transactions and multihash for the wallet's public key. */
  async prepare(trader: Caller, partyHint: string, publicKey: string): Promise<PartyTopology> {
    const signer = await computeSigningIdentity(publicKey).catch(throwTopologyError);
    const traderLedger = createLedgerForCaller(ledgerApiUrl, trader.accessToken);
    const participant = await loadParticipantId(traderLedger);
    const partyId = formatExternalPartyId(partyHint, signer.fingerprint);
    const synchronizerId = await loadSynchronizerId();
    if (await loadEffectiveParty(partyId, synchronizerId)) {
      throw new HttpError(409, 'This party is already registered on the synchronizer', 'PARTY_ALREADY_EXISTS');
    }
    return generatePartyTopology(traderLedger, synchronizerId, partyHint, signer.algorithm, {
      partyId,
      publicKey,
      publicKeyFingerprint: signer.fingerprint,
      participantId: participant,
    }).catch(throwTopologyError);
  },

  /** Submits the signed topology for the trader. A repeat allocation still requires confirmation. */
  async allocate(trader: Caller, party: PartyTopology, signature: string): Promise<void> {
    try {
      await allocateExternalParty(
        () => createLedgerForCaller(ledgerApiUrl, trader.accessToken),
        await loadSynchronizerId(),
        party,
        signature,
        trader.account.subject,
        dexIdentityProviderId,
      );
    } catch (error) {
      const reason = classifyAllocationFailure(error);
      // A lost response still needs confirmation of the effective mapping.
      if (reason === 'already-allocated') return;
      if (reason) {
        const [status, detail, code] = allocationRefusals[reason];
        throw new HttpError(status, detail, code, { cause: error });
      }
      throwTopologyError(error);
    }
  },

  /**
   * Checks the party's mapping, trader rights, local identity and package vetting before binding.
   * Returns false when both the mapping and the trader's actAs right are absent.
   */
  async isRegistered(trader: Caller, party: PartyTopology): Promise<boolean> {
    const traderLedger = createLedgerForCaller(ledgerApiUrl, trader.accessToken);
    const synchronizerId = await loadSynchronizerId();
    const [mapping, rights] = await Promise.all([
      loadEffectiveParty(party.partyId, synchronizerId),
      listUserRights(traderLedger, trader.account.subject),
    ]);
    if (rights.some(({ kind }) => kind && ('IdentityProviderAdmin' in kind || 'ParticipantAdmin' in kind)))
      throw new AccessDenied();
    const canActAs = rights.some(
      ({ kind }) => kind && 'CanActAs' in kind && kind.CanActAs.value.party === party.partyId,
    );
    if (!mapping && !canActAs) return false;
    if (mapping) verifyEffectiveParty(mapping, party);
    if (!mapping || !canActAs || !isHostActive(mapping.participants[0]))
      throw createUnconfirmedError('The participant has not confirmed this user’s party assignment');
    const { dexId } = await loadPackages();
    if (!(await isLocalParty(traderLedger, party, dexIdentityProviderId))) {
      throw createUnconfirmedError('The participant has not confirmed this party in the DEX identity provider');
    }
    if (!(await isHostedAndVetted(traderLedger, synchronizerId, party, dexIdentityProviderId, dexId))) {
      throw createUnconfirmedError('The venue has not confirmed hosting permissions and DEX package vetting');
    }
    return true;
  },
};

export type ExternalParties = typeof externalParties;
