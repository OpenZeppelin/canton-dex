import type { PartyTopology } from '@canton-dex/shared';
import { isHostActive } from '@canton-dex/shared/topology';
import {
  allocateExternalParty,
  allocationFailure,
  connectedSynchronizers,
  generatePartyTopology,
  isLocalParty,
  participantId,
  isHostedAndVetted,
} from '../canton/external-parties.js';
import { ledgerForCaller, userRights } from '../canton/ledger.js';
import { externalPartyId, signingIdentity } from '../canton/party-topology.js';
import { ensureDexLedgerUser } from '../iam/ledger-user.js';
import type { Caller } from '../iam/authentication.js';
import { dexIdentityProviderId, ledgerApiUrl } from '../platform/config.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import { operatorLedger } from '../venue/pools.js';
import { packages } from '../venue/packages.js';
import { effectiveParty, throwTopologyError, verifyEffectiveParty } from './party-topology.js';

const unconfirmed = (detail: string) => new HttpError(503, detail, 'PARTY_ALLOCATION_UNCONFIRMED');

/** Registers a wallet-controlled party on the venue participant. Except for creating the user, every call uses the trader's own token. */
export const externalParties = {
  /** Creates the approved trader's Ledger API user, without rights, when they prepare their party. The operator service creates it. */
  async enableUser(trader: Caller): Promise<void> {
    await ensureDexLedgerUser(operatorLedger.api, trader.account.subject);
  },

  /** Returns the participant's exact topology transactions and multihash for the wallet's public key. */
  async prepare(trader: Caller, partyHint: string, publicKey: string): Promise<PartyTopology> {
    const signer = await signingIdentity(publicKey).catch(throwTopologyError);
    const traderLedger = ledgerForCaller(ledgerApiUrl, trader.accessToken);
    const [participant, synchronizers] = await Promise.all([
      participantId(traderLedger),
      connectedSynchronizers(operatorLedger.api, { party: await operatorLedger.primaryParty() }),
    ]);
    const [venueSynchronizer] = synchronizers;
    if (!venueSynchronizer || synchronizers.length !== 1) throw new Error('Expected exactly one venue synchronizer');
    const { synchronizerId } = venueSynchronizer;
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

  /** Submits the stored topology and wallet signature. Canton grants actAs to the initiating trader. */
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
