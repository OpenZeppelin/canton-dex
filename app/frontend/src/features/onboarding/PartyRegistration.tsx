import type { DexClient, Onboarding } from '@canton-dex/client';
import {
  isKeyIndex,
  MAX_KEY_INDEX,
  multiHashHex,
  type WalletKey,
  type WalletSession,
} from '@canton-dex/client/wallets';
import { Input, Label, LoadingButton } from '@openzeppelin/ui-components';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ErrorBanner, useAction } from '../../app/async';

interface PartyRegistrationProps {
  client: DexClient;
  onboarding: Onboarding;
  onChanged: () => void;
  session: WalletSession;
}

function unexpiredPreparation(party: Onboarding['party']) {
  return party?.status === 'PREPARED' && Date.parse(party.expiresAt) > Date.now() ? party : null;
}

export function PartyRegistration({ client, onboarding, session, onChanged }: PartyRegistrationProps) {
  const [keyIndexText, setKeyIndexText] = useState('0');
  const [walletKey, setWalletKey] = useState<WalletKey>();
  const party = unexpiredPreparation(onboarding.party);
  const latestParty = useRef(party);
  useLayoutEffect(() => {
    latestParty.current = party;
  }, [party]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const expiresAt = party?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = window.setTimeout(onChanged, Math.max(0, Date.parse(expiresAt) - Date.now()));
    return () => {
      window.clearTimeout(timer);
    };
  }, [expiresAt, onChanged]);

  const partyHint = onboarding.review?.partyHint ?? onboarding.suggestedPartyHint;
  const hashHex = party && multiHashHex(party.multiHash);
  const invalidHash = !!party && !hashHex;
  const keyMatchesPreparation =
    !!walletKey && walletKey.publicKey === party?.publicKey && walletKey.fingerprint === party.publicKeyFingerprint;
  const keyIndex = Number(keyIndexText);
  const validKeyIndex = keyIndexText !== '' && isKeyIndex(keyIndex);
  // A result that arrives after this screen closed or the wallet session changed must not be used.
  const stillWanted = () => mounted.current && session.isCurrent();

  const register = useAction(async () => {
    if (!stillWanted() || !validKeyIndex) return;
    if (party && keyMatchesPreparation) {
      if (invalidHash) return;
      if (!unexpiredPreparation(party)) throw new Error('The registration expired. Prepare it again.');
      const signed = await session.wallet.signTopology({ ...party, partyHint }, walletKey, keyIndex);
      if (!stillWanted()) return;
      // The signature is only for the preparation that was on screen when the wallet was asked.
      const latest = unexpiredPreparation(latestParty.current);
      if (
        latest?.preparationId !== party.preparationId ||
        latest.expiresAt !== party.expiresAt ||
        latest.multiHash !== party.multiHash
      ) {
        throw new Error('The registration changed or expired. Review it and try again.');
      }
      if (signed.fingerprint !== walletKey.fingerprint)
        throw new Error('The signature came from a different wallet key.');
      try {
        await client.onboarding.confirmParty(onboarding.id, {
          preparationId: party.preparationId,
          signature: signed.signature,
        });
      } finally {
        if (stillWanted()) onChanged();
      }
    } else {
      const key = walletKey ?? (await session.wallet.publicKey(keyIndex));
      if (!stillWanted()) return;
      const prepared =
        unexpiredPreparation(latestParty.current) ??
        (await client.onboarding.prepareParty(onboarding.id, { publicKey: key.publicKey })).party;
      if (!stillWanted()) return;
      if (!prepared || key.publicKey !== prepared.publicKey || key.fingerprint !== prepared.publicKeyFingerprint) {
        throw new Error('Choose the wallet and key index used to prepare this party.');
      }
      setWalletKey(key);
      onChanged();
    }
  });

  return (
    <div className="grid w-full gap-3">
      <h3>Register your party</h3>
      <dl className="grid gap-1 break-all text-sm">
        <dt>{party ? 'Party ID' : 'Party name'}</dt>
        <dd>{party?.partyId ?? partyHint}</dd>
        {party && (
          <>
            <dt>Synchronizer</dt>
            <dd>{party.synchronizerId}</dd>
          </>
        )}
        {hashHex && (
          <>
            <dt>Registration hash</dt>
            <dd className="font-mono">{hashHex}</dd>
          </>
        )}
      </dl>
      <details>
        <summary className="cursor-pointer text-sm">Wallet key details</summary>
        <Label htmlFor="canton-key-index">Canton key index</Label>
        <Input
          id="canton-key-index"
          type="number"
          min={0}
          max={MAX_KEY_INDEX}
          value={keyIndexText}
          disabled={register.pending}
          onChange={(event) => {
            setKeyIndexText(event.target.value);
            setWalletKey(undefined);
            register.clearError();
          }}
        />
        {party && (
          <dl className="mt-2 grid gap-1 break-all text-sm">
            <dt>Signing key fingerprint</dt>
            <dd>{party.publicKeyFingerprint}</dd>
            <dt>Hosting participant</dt>
            <dd>{party.participantId}</dd>
          </dl>
        )}
      </details>
      {invalidHash ? (
        <p role="alert">The venue returned an invalid registration hash.</p>
      ) : (
        <ErrorBanner error={register.error} />
      )}
      <LoadingButton
        loading={register.pending}
        disabled={register.pending || !validKeyIndex || invalidHash}
        onClick={() => {
          void register.perform();
        }}
      >
        {!party ? 'Prepare party' : keyMatchesPreparation ? 'Sign and register with MetaMask' : 'Verify wallet key'}
      </LoadingButton>
    </div>
  );
}
