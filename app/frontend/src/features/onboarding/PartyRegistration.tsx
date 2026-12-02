import type { DexClient, Onboarding } from '@canton-dex/client';
import {
  isKeyIndex,
  MAX_KEY_INDEX,
  multiHashHex,
  type WalletKey,
  type WalletSession,
} from '@canton-dex/client/wallets';
import { preparationTimeRemaining, registrationPartyHint } from '@canton-dex/shared';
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
  return party?.status === 'PREPARED' && preparationTimeRemaining(party.expiresAt, Date.now()) > 0 ? party : null;
}

/** The trader prepares a party, then proves the wallet holds its key, then signs. */
const STEP_LABELS = {
  prepare: 'Prepare party',
  verify: 'Verify wallet key',
  sign: 'Sign and register with MetaMask',
};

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
    const timer = window.setTimeout(onChanged, Math.max(0, preparationTimeRemaining(expiresAt, Date.now())));
    return () => {
      window.clearTimeout(timer);
    };
  }, [expiresAt, onChanged]);

  const partyHint = registrationPartyHint(onboarding);
  const hashHex = party && multiHashHex(party.multiHash);
  const invalidHash = !!party && !hashHex;
  const keyIndex = Number(keyIndexText);
  const validKeyIndex = keyIndexText !== '' && isKeyIndex(keyIndex);
  const verifiedKey =
    walletKey?.publicKey === party?.publicKey && walletKey?.fingerprint === party?.publicKeyFingerprint
      ? walletKey
      : undefined;
  const step = !party ? 'prepare' : verifiedKey ? 'sign' : 'verify';
  // A result that arrives after this screen closed or the wallet session changed must not be used.
  const stillWanted = () => mounted.current && session.isCurrent();

  async function prepareOrVerify() {
    const key = walletKey ?? (await session.wallet.publicKey(keyIndex));
    if (!stillWanted()) return;
    const prepared =
      unexpiredPreparation(latestParty.current) ??
      (await client.onboarding.prepareParty(onboarding.id, { publicKey: key.publicKey })).party;
    if (!stillWanted()) return;
    if (key.publicKey !== prepared?.publicKey || key.fingerprint !== prepared.publicKeyFingerprint) {
      throw new Error('Choose the wallet and key index used to prepare this party.');
    }
    setWalletKey(key);
    onChanged();
  }

  async function sign(prepared: NonNullable<typeof party>, key: WalletKey) {
    if (!unexpiredPreparation(prepared)) throw new Error('The registration expired. Prepare it again.');
    const signed = await session.wallet.signTopology({ ...prepared, partyHint }, key, keyIndex);
    if (!stillWanted()) return;
    // The signature is only for the preparation that was on screen when the wallet was asked.
    const latest = unexpiredPreparation(latestParty.current);
    if (
      latest?.preparationId !== prepared.preparationId ||
      latest.expiresAt !== prepared.expiresAt ||
      latest.multiHash !== prepared.multiHash
    ) {
      throw new Error('The registration changed or expired. Review it and try again.');
    }
    if (signed.fingerprint !== key.fingerprint) throw new Error('The signature came from a different wallet key.');
    try {
      await client.onboarding.confirmParty(onboarding.id, {
        preparationId: prepared.preparationId,
        signature: signed.signature,
      });
    } finally {
      if (stillWanted()) onChanged();
    }
  }

  const register = useAction(async () => {
    if (!stillWanted() || !validKeyIndex) return;
    if (!party || !verifiedKey) await prepareOrVerify();
    else if (!invalidHash) await sign(party, verifiedKey);
  });

  return (
    <div className="party-registration grid w-full gap-3">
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
        className="workspace-primary"
        loading={register.pending}
        disabled={register.pending || !validKeyIndex || invalidHash}
        onClick={() => {
          void register.perform();
        }}
      >
        {STEP_LABELS[step]}
      </LoadingButton>
    </div>
  );
}
