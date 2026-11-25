import type { DexClient, Onboarding } from '@canton-dex/client';
import { isKeyIndex, MAX_KEY_INDEX, topologyHex, type CantonWallet, type WalletSession } from '@canton-dex/client/wallets';
import { Banner, Input, Label, LoadingButton } from '@openzeppelin/ui-components';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAction, useLive } from '../../app/useAsync';

interface PartyRegistrationProps {
  client: DexClient;
  request: Onboarding;
  onChanged: () => void;
  session: WalletSession;
}

function unexpired(party: Onboarding['party']) {
  return party?.status === 'PREPARED' && Date.parse(party.expiresAt) > Date.now() ? party : null;
}

export function PartyRegistration({ client, request, session, onChanged }: PartyRegistrationProps) {
  const [keyIndex, setKeyIndex] = useState('0');
  const [key, setKey] = useState<Awaited<ReturnType<CantonWallet['publicKey']>>>();
  const live = useLive();
  const party = unexpired(request.party);
  const latestParty = useRef(party);
  useLayoutEffect(() => { latestParty.current = party; }, [party]);
  const expiresAt = party?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = window.setTimeout(onChanged, Math.max(0, Date.parse(expiresAt) - Date.now()));
    return () => { window.clearTimeout(timer); };
  }, [expiresAt, onChanged]);

  const partyHint = request.review?.partyHint ?? request.suggestedPartyHint;
  const hash = topologyHex(party?.multiHash);
  const transactions = party?.topologyTransactions;
  const signingRequest = transactions?.length && party?.multiHash && hash && partyHint && party.partyId && party.participantId ? {
    partyHint,
    partyId: party.partyId,
    participantId: party.participantId,
    multiHash: party.multiHash,
    topologyTransactions: transactions,
  } : null;
  const preparationError = party && !signingRequest
    ? (hash ? 'The venue returned incomplete registration details.' : 'The venue returned an invalid registration hash.')
    : null;
  const matchingKey = !!key && key.publicKey === party?.publicKey && key.fingerprint === party.publicKeyFingerprint;
  const index = Number(keyIndex);
  const current = () => live() && session.isCurrent();

  const action = useAction(async () => {
    if (!current() || !keyIndex || !isKeyIndex(index)) return;
    if (party && matchingKey) {
      if (!signingRequest) return;
      if (!unexpired(party)) throw new Error('The registration expired. Prepare it again.');
      const signed = await session.wallet.signTopology(signingRequest, key, index);
      if (!current()) return;
      const latest = unexpired(latestParty.current);
      if (latest?.preparationId !== party.preparationId || latest.expiresAt !== party.expiresAt || latest.multiHash !== party.multiHash) {
        throw new Error('The registration changed or expired. Review it and try again.');
      }
      if (signed.fingerprint !== key.fingerprint) throw new Error('The signature came from a different wallet key.');
      try {
        await client.onboarding.confirmParty(request.id, { preparationId: party.preparationId, signature: signed.signature });
      } finally {
        if (current()) onChanged();
      }
    } else {
      const signer = key ?? await session.wallet.publicKey(index);
      if (!current()) return;
      const next = unexpired(latestParty.current) ?? (await client.onboarding.prepareParty(request.id, { publicKey: signer.publicKey })).party;
      if (!current()) return;
      if (!next || signer.publicKey !== next.publicKey || signer.fingerprint !== next.publicKeyFingerprint) {
        throw new Error('Choose the wallet and key index used to prepare this party.');
      }
      setKey(signer);
      onChanged();
    }
  });

  return (
    <div className="grid w-full gap-3">
      <h3>Register your party</h3>
      <dl className="grid gap-1 break-all text-sm">
        <dt>{party ? 'Party ID' : 'Party name'}</dt>
        <dd>{party?.partyId ?? partyHint}</dd>
        {party?.synchronizerId && <><dt>Synchronizer</dt><dd>{party.synchronizerId}</dd></>}
        {hash && <><dt>Registration hash</dt><dd className="font-mono">{hash}</dd></>}
      </dl>
      <details>
        <summary className="cursor-pointer text-sm">Wallet key details</summary>
        <Label htmlFor="canton-key-index">Canton key index</Label>
        <Input id="canton-key-index" type="number" min={0} max={MAX_KEY_INDEX} value={keyIndex}
          disabled={action.pending} onChange={(event) => {
            setKeyIndex(event.target.value);
            setKey(undefined);
            action.clearError();
          }} />
        {party && (
          <dl className="mt-2 grid gap-1 break-all text-sm">
            <dt>Signing key fingerprint</dt><dd>{party.publicKeyFingerprint}</dd>
            {party.participantId && <><dt>Hosting participant</dt><dd>{party.participantId}</dd></>}
          </dl>
        )}
      </details>
      {preparationError ? <p role="alert">{preparationError}</p> : action.error && (
        <Banner variant="error" dismissible={false}>{action.error.message}</Banner>
      )}
      <LoadingButton loading={action.pending} disabled={action.pending || keyIndex === '' || !isKeyIndex(index) || !!preparationError} onClick={() => { void action.perform(); }}>
        {!party ? 'Prepare party' : matchingKey ? 'Sign and register with MetaMask' : 'Verify wallet key'}
      </LoadingButton>
    </div>
  );
}
