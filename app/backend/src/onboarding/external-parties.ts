import type { PartyTopology } from '@canton-dex/shared';
import { externalPartyId, isHostActive } from '@canton-dex/shared/topology';
import {
  allocateExternalParty,
  allocationFailure,
  generatePartyTopology,
  isLocalParty,
  participantId,
  isHostedAndVetted,
} from '../canton/external-parties.js';
import { ledgerForCaller, LedgerUserAlreadyHasParty, userRights } from '../canton/ledger.js';
import { signingIdentity } from '../canton/party-topology.js';
import { ensureDexLedgerUser, InactiveOrMismatchedLedgerUser } from '../iam/ledger-user.js';
import type { Caller } from '../iam/authentication.js';
import { dexIdentityProviderId, ledgerApiUrl } from '../platform/config.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import { operatorLedger, venueSynchronizer } from '../venue/pools.js';
import { packages } from '../venue/packages.js';
import { effectiveParty, throwTopologyError, verifyEffectiveParty } from './party-topology.js';

const unconfirmed = (detail: string) => new HttpError(503, detail, 'PARTY_ALLOCATION_UNCONFIRMED');

/**
 * Registers wallet-controlled parties on the venue participant. The operator provisions users and
 * identifies the venue synchronizer. The trader's token authorizes topology generation and allocation.
 */
export const externalParties = {
  /** Creates or verifies the trader's Ledger API user without granting any rights. */
  async enableUser(trader: Caller, options?: { preservePrimaryParty: true }): Promise<void> {
    try {
      await ensureDexLedgerUser(operatorLedger.api, trader.account.subject, options);
    } catch (error) {
      if (error instanceof LedgerUserAlreadyHasParty) {
        throw new HttpError(
          409,
          'Your Ledger API user already has a primary party. Choose “Use an existing party” to connect it.',
        );
      }
      if (error instanceof InactiveOrMismatchedLedgerUser) throw new HttpError(403, error.message);
      throw error;
    }
  },

  /** Returns the participant's exact topology transactions and multihash for the wallet's public key. */
  async prepare(trader: Caller, partyHint: string, publicKey: string): Promise<PartyTopology> {
    const signer = await signingIdentity(publicKey).catch(throwTopologyError);
    const traderLedger = ledgerForCaller(ledgerApiUrl, trader.accessToken);
    const [participant, synchronizerId] = await Promise.all([
      participantId(traderLedger),
      operatorLedger.primaryParty().then(venueSynchronizer),
    ]);
    const partyId = externalPartyId(partyHint, signer.fingerprint);
    if (await effectiveParty(partyId, synchronizerId)) {
      throw new HttpError(409, 'This party is already registered on the synchronizer', 'PARTY_ALREADY_EXISTS');
    }
    return generatePartyTopology(traderLedger, partyHint, signer.algorithm, {
      partyId,
      publicKey,
      publicKeyFingerprint: signer.fingerprint,
      participantId: participant,
      synchronizerId,
    }).catch(throwTopologyError);
  },

  /** Submits the signed topology for the trader. A repeat allocation still requires confirmation. */
  async allocate(trader: Caller, party: PartyTopology, signature: string): Promise<void> {
    try {
      await allocateExternalParty(
        () => ledgerForCaller(ledgerApiUrl, trader.accessToken),
        party,
        signature,
        trader.account.subject,
        dexIdentityProviderId,
      );
    } catch (error) {
      const reason = allocationFailure(error);
      // A lost response still needs confirmation of the effective mapping.
      if (reason === 'already-allocated') return;
      if (reason === 'invalid-argument')
        throw new HttpError(400, 'Canton rejected the signed party topology', 'PARTY_ALLOCATION_REJECTED');
      if (reason === 'unauthorized') {
        throw new HttpError(
          403,
          'Canton rejected the trader’s registration authorization',
          'PARTY_ALLOCATION_REJECTED',
        );
      }
      throwTopologyError(error);
    }
  },

  /**
   * Checks the party's mapping, trader rights, local identity and package vetting before binding.
   * Returns false when both the mapping and the trader's actAs right are absent.
   */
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
    if (!mapping || !canActAs || !isHostActive(mapping.participants[0]))
      throw unconfirmed('The participant has not confirmed this user’s party assignment');
    const { dexId } = await packages();
    if (!(await isLocalParty(traderLedger, party, dexIdentityProviderId))) {
      throw unconfirmed('The participant has not confirmed this party in the DEX identity provider');
    }
    if (!(await isHostedAndVetted(traderLedger, party, dexIdentityProviderId, dexId))) {
      throw unconfirmed('The venue has not confirmed hosting permissions and DEX package vetting');
    }
    return true;
  },
};

export type ExternalParties = typeof externalParties;
