import type { DexClient, Onboarding } from '@canton-dex/client';
import { Banner, Input, Label, LoadingButton } from '@openzeppelin/ui-components';
import { useState } from 'react';
import { useAction, useLive } from '../../app/useAsync';
import { useWalletConnection, type SelectedWallet } from '../../app/walletConnection';
import { topologyHex } from '../../wallet/snap';
import { isKeyIndex, MAX_KEY_INDEX, type CantonWallet } from '../../wallet/types';
import { WalletConnection } from './WalletPicker';

interface RegistrationProps {
  client: DexClient;
  request: Onboarding;
  onChanged: () => void;
}

export function PartyRegistration(props: RegistrationProps) {
  const { session } = useWalletConnection();
  return (
    <>
      <WalletConnection />
      {session?.kind === 'snap' && <SnapRegistration {...props} session={session} />}
      {session?.kind === 'cip103' && <p>To register a new party at this venue, connect MetaMask with the Canton Snap.</p>}
    </>
  );
}

function SnapRegistration({ client, request, session, onChanged }: RegistrationProps & {
  session: Extract<SelectedWallet, { kind: 'snap' }>;
}) {
  const [keyIndex, setKeyIndex] = useState('0');
  const [key, setKey] = useState<Awaited<ReturnType<CantonWallet['publicKey']>>>();
  const live = useLive();
  const party = request.party?.status === 'PREPARED' ? request.party : null;
  const hash = topologyHex(party?.multiHash);
  const unexpiredPreparation = () => party && Date.parse(party.expiresAt) > Date.now() ? party : null;
  const invalidHash = !!unexpiredPreparation() && !hash;
  const matchingKey = !!key && key.publicKey === party?.publicKey && key.fingerprint === party.publicKeyFingerprint;
  const index = Number(keyIndex);
  const current = () => live() && session.isCurrent();

  const action = useAction(async () => {
    if (!current() || !keyIndex || !isKeyIndex(index)) return;
    const prepared = unexpiredPreparation();
    if (prepared && matchingKey) {
      if (!prepared.multiHash) throw new Error('The venue has not provided a registration hash.');
      const signed = await session.wallet.signTopology(prepared.multiHash, index);
      if (!current()) return;
      if (!unexpiredPreparation()) throw new Error('The registration expired. Prepare it again to sign the new request.');
      if (signed.fingerprint !== key.fingerprint) throw new Error('The signature came from a different wallet key.');
      try {
        await client.onboarding.confirmParty(request.id, { preparationId: prepared.preparationId, signature: signed.signature });
      } finally {
        if (current()) onChanged();
      }
    } else {
      const signer = key ?? await session.wallet.publicKey(index);
      if (!current()) return;
      const next = unexpiredPreparation() ?? (await client.onboarding.prepareParty(request.id, { publicKey: signer.publicKey })).party;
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
        <dd>{party?.partyId ?? request.review?.partyHint ?? request.suggestedPartyHint}</dd>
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
          </dl>
        )}
      </details>
      {action.error && <Banner variant="error" dismissible={false}>{action.error.message}</Banner>}
      {invalidHash && <p role="alert">The venue returned an invalid registration hash.</p>}
      <LoadingButton loading={action.pending} disabled={action.pending || keyIndex === '' || !isKeyIndex(index) || invalidHash} onClick={() => { void action.perform(); }}>
        {!unexpiredPreparation() ? 'Prepare party' : matchingKey ? 'Sign and register with MetaMask' : 'Verify wallet key'}
      </LoadingButton>
    </div>
  );
}
