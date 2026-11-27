import {
  isPreparationExpired,
  preparationTimeRemaining,
  registrationPartyHint,
  type Onboarding,
  type PartyPreparation,
} from '@canton-dex/shared';
import type { DexClient } from '../client.js';
import type { WalletSession } from './connection.js';
import { isKeyIndex, multiHashHex, type WalletKey } from './wallet.js';

function prepared({ party }: Onboarding) {
  return party?.status === 'PREPARED' && !isPreparationExpired(party.expiresAt) ? party : null;
}

function matches(key: WalletKey, party: PartyPreparation | null) {
  return !!party && key.publicKey === party.publicKey && key.fingerprint === party.publicKeyFingerprint;
}

export function createSnapRegistration(
  api: DexClient['onboarding'],
  session: WalletSession,
  onChanged: () => void,
  request: Onboarding,
) {
  let visibleParty: PartyPreparation | null;
  let verified: { key: WalletKey; index: number } | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  function syncRequest(next: Onboarding) {
    request = next;
    clearTimeout(expiryTimer);
    visibleParty = prepared(request);
    if (visibleParty) {
      expiryTimer = setTimeout(
        () => {
          visibleParty = null;
          onChanged();
        },
        preparationTimeRemaining(visibleParty.expiresAt, Date.now()),
      );
    }
  }
  function checkSession() {
    if (!session.isCurrent()) throw new Error('The wallet account or network changed. Connect again.');
  }
  function currentPreparation(expected: PartyPreparation) {
    const latest = prepared(request);
    if (
      latest?.preparationId !== expected.preparationId ||
      latest.expiresAt !== expected.expiresAt ||
      latest.multiHash !== expected.multiHash
    ) {
      throw new Error('The registration changed or expired. Review it and try again.');
    }
    return latest;
  }
  function resolve(input: string) {
    const index = Number(input);
    const party = visibleParty;
    const hash = party && multiHashHex(party.multiHash);
    const hint = registrationPartyHint(request);
    const signing =
      hash &&
      hint &&
      party.partyId &&
      party.participantId &&
      Array.isArray(party.topologyTransactions) &&
      party.topologyTransactions.length
        ? { ...party, partyHint: hint }
        : null;
    const error =
      party && !signing
        ? hash
          ? 'The venue returned incomplete registration details.'
          : 'The venue returned an invalid registration hash.'
        : null;
    const key = verified?.index === index && matches(verified.key, party) ? verified.key : null;
    return { index, party, hash, hint, signing, key, error, enabled: !!input && isKeyIndex(index) && !error };
  }
  syncRequest(request);
  return {
    syncRequest,
    changeKeyIndex() {
      verified = undefined;
    },
    dispose: () => {
      clearTimeout(expiryTimer);
    },
    view(input: string) {
      const { party, hash, hint, key, error, enabled } = resolve(input);
      return {
        error,
        enabled,
        label: !party ? 'Prepare party' : key ? 'Sign and register with MetaMask' : 'Verify wallet key',
        details: [
          [party ? 'Party ID' : 'Party name', party?.partyId ?? hint],
          ['Synchronizer', party?.synchronizerId],
          ['Registration hash', hash],
        ] as const,
        keyDetails: [
          ['Signing key fingerprint', party?.publicKeyFingerprint],
          ['Hosting participant', party?.participantId],
        ] as const,
      };
    },
    async submit(input: string) {
      checkSession();
      const { index, party, key, signing, error, enabled } = resolve(input);
      if (party && !prepared(request)) {
        visibleParty = null;
        throw new Error('The registration expired. Prepare it again.');
      }
      if (!enabled) throw new Error(error ?? 'Choose a valid Canton key index.');
      if (!party || !key || !signing) {
        const signer = await session.wallet.publicKey(index);
        checkSession();
        const next = party
          ? currentPreparation(party)
          : (prepared(request) ?? prepared(await api.prepareParty(request.id, { publicKey: signer.publicKey })));
        checkSession();
        if (!matches(signer, next)) throw new Error('Choose the wallet and key index used to prepare this party.');
        verified = { index, key: signer };
        onChanged();
        return;
      }
      const signed = await session.wallet.signTopology(signing, key, index);
      checkSession();
      currentPreparation(party);
      if (signed.fingerprint !== key.fingerprint) throw new Error('The signature came from a different wallet key.');
      try {
        await api.submitPartySignature(request.id, { preparationId: party.preparationId, signature: signed.signature });
      } finally {
        if (session.isCurrent()) onChanged();
      }
    },
  };
}
