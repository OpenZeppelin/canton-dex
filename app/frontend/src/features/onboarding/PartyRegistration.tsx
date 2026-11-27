import type { DexClient, Onboarding } from '@canton-dex/client';
import { createPartyWizard, MAX_KEY_INDEX } from '@canton-dex/client/wallets';
import { Banner, Button, Input, Label, LoadingButton } from '@openzeppelin/ui-components';
import { Fragment, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import { useWalletConnection } from '../../app/walletConnection';

type Wizard = ReturnType<typeof createPartyWizard>;

export function PartyRegistration({
  client,
  request,
  onChanged,
}: {
  client: DexClient;
  request: Onboarding;
  onChanged: () => void;
}) {
  const { connection } = useWalletConnection();
  const initialRequest = useRef(request);
  const [wizard, setWizard] = useState<Wizard>();
  useLayoutEffect(() => {
    const controller = createPartyWizard({
      request: initialRequest.current,
      onboarding: client.onboarding,
      onChanged,
      gatewayUrl: import.meta.env.VITE_WALLET_GATEWAY_URL,
      snapConnection: connection,
    });
    setWizard(controller);
    return () => {
      controller.dispose();
    };
  }, [client, connection, onChanged]);
  useLayoutEffect(() => {
    wizard?.syncRequest(request);
  }, [request, wizard]);

  return wizard && <PartySteps wizard={wizard} conflict={request.status === 'PARTY_CONFLICT'} />;
}

type StepProps = { wizard: Wizard; state: ReturnType<Wizard['getSnapshot']> };

function PartySteps({ wizard, conflict }: { wizard: Wizard; conflict: boolean }) {
  const state = useSyncExternalStore(wizard.subscribe, wizard.getSnapshot);
  const section = useRef<HTMLElement>(null);
  const focusAfterChange = useRef(false);
  useLayoutEffect(() => {
    if (!focusAfterChange.current) return;
    focusAfterChange.current = false;
    const selector = state.phase === 'party' ? '#party-id' : 'button:not(:disabled)';
    section.current?.querySelector<HTMLElement>(selector)?.focus();
  }, [state.phase, state.submitted]);

  function changeParty() {
    focusAfterChange.current = true;
    wizard.changeParty();
  }

  return (
    <section ref={section} className="grid w-full gap-3" aria-label="Party setup">
      {conflict && state.phase !== 'confirmed' && (
        <p role="alert">This party could not be linked to your account. Choose another party.</p>
      )}
      <fieldset className="grid min-w-0 gap-3" disabled={state.busy && state.phase !== 'wallet' && !state.submitted}>
        <PartyStep wizard={wizard} state={state} onChangeParty={changeParty} />
      </fieldset>
      {state.error && (
        <Banner variant="error" dismissible={false}>
          {state.error}
        </Banner>
      )}
      {state.phase !== 'intent' && state.phase !== 'confirmed' && (
        <Button
          className="w-fit"
          variant="link"
          onClick={() => {
            wizard.back();
          }}
        >
          {state.phase === 'snap' ? 'Disconnect MetaMask' : 'Back'}
        </Button>
      )}
    </section>
  );
}

function PartyStep({ wizard, state, onChangeParty }: StepProps & { onChangeParty: () => void }): ReactElement {
  switch (state.phase) {
    case 'intent':
      return (
        <>
          <h3>Would you like to create a new party or use an existing one?</h3>
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => {
                wizard.chooseIntent('create');
              }}
            >
              Create a new party
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                wizard.chooseIntent('existing');
              }}
            >
              Use an existing party
            </Button>
          </div>
        </>
      );
    case 'wallet':
      return <WalletChoices wizard={wizard} state={state} />;
    case 'snap':
      return <SnapParty wizard={wizard} busy={state.busy} />;
    case 'create':
      return (
        <>
          <h3>Create a party</h3>
          <p>Complete the creation in your wallet, then return here to confirm the Party ID.</p>
          <Button onClick={() => void wizard.startCreation()}>Create party in wallet</Button>
        </>
      );
    case 'party':
      return <LinkParty wizard={wizard} state={state} onChangeParty={onChangeParty} />;
    case 'confirmed':
      return (
        <>
          <h3>Party verified</h3>
          <p role="status">
            The venue verified your control of <code className="break-all">{state.partyId}</code>.
          </p>
        </>
      );
  }
}

function WalletChoices({ wizard, state }: StepProps) {
  return (
    <>
      <h3>Choose a wallet</h3>
      {state.submitted && (
        <p role="status">
          Reconnect a wallet for <code className="break-all whitespace-break-spaces">{state.partyId}</code> to authorize
          again.
        </p>
      )}
      {state.options.map((option) => (
        <div key={option.id} className="grid justify-items-start gap-2">
          <Button
            className="aria-disabled:opacity-50"
            variant="secondary"
            disabled={!!option.disabledReason}
            aria-disabled={state.busy || undefined}
            aria-describedby={option.disabledReason ? `reason-${option.id}` : undefined}
            onClick={() => void wizard.connect(option.id)}
          >
            Connect {option.label}
          </Button>
          {option.disabledReason && (
            <p id={`reason-${option.id}`} className="text-sm text-muted-foreground">
              {option.disabledReason}
            </p>
          )}
        </div>
      ))}
      {state.offerManualCreation && (
        <Button variant="secondary" disabled={state.busy} onClick={() => void wizard.startCreation()}>
          Continue in my wallet
        </Button>
      )}
      {state.busy && <p role="status">Continue in your wallet to connect.</p>}
    </>
  );
}

function LinkParty({ wizard, state, onChangeParty }: StepProps & { onChangeParty: () => void }) {
  return (
    <>
      <h3>Link your party</h3>
      {state.creationInstructions && <p role="status">{state.creationInstructions}</p>}
      <Label htmlFor="party-id">Party ID</Label>
      <Input
        id="party-id"
        list="wallet-parties"
        value={state.partyId}
        disabled={state.submitted}
        aria-invalid={!!state.partyIdIssue}
        aria-describedby={state.partyIdIssue ? 'party-id-issue' : undefined}
        placeholder="Select or enter the full Party ID"
        onChange={(event) => {
          wizard.selectParty(event.target.value);
        }}
      />
      <datalist id="wallet-parties">
        {state.accounts.map((id) => (
          <option key={id} value={id} />
        ))}
      </datalist>
      {state.partyId && <p className="break-all whitespace-break-spaces font-mono text-sm">{state.partyId}</p>}
      {state.partyIdIssue && (
        <p id="party-id-issue" role="status">
          {state.partyIdIssue}
        </p>
      )}
      {state.submitted && (
        <p id="party-confirmation" role="status">
          Waiting for Canton to confirm your proof. If you closed the wallet before approving, choose Authorize again.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {state.submitted ? (
          <>
            <Button
              className="aria-disabled:opacity-50"
              aria-disabled={!state.canLink}
              aria-busy={state.checkingProof}
              aria-describedby="party-confirmation"
              onClick={() => {
                if (state.canLink) void wizard.link();
              }}
            >
              Check confirmation
            </Button>
            <Button
              variant="secondary"
              aria-describedby="party-confirmation"
              disabled={state.busy}
              onClick={() => void wizard.authorizeAgain()}
            >
              Authorize again
            </Button>
            <Button variant="secondary" onClick={onChangeParty}>
              Choose another party
            </Button>
          </>
        ) : (
          <>
            <LoadingButton loading={state.busy} disabled={!state.canLink} onClick={() => void wizard.link()}>
              Link party
            </LoadingButton>
            <Button variant="secondary" onClick={() => void wizard.refreshAccounts()}>
              Refresh accounts
            </Button>
            {state.canReopenCreation && (
              <Button variant="secondary" onClick={() => void wizard.reopenCreation()}>
                Reopen wallet form
              </Button>
            )}
          </>
        )}
      </div>
    </>
  );
}

function SnapParty({ wizard, busy }: { wizard: Wizard; busy: boolean }) {
  const [index, setIndex] = useState('0');
  const view = wizard.snapView(index);
  if (!view) return null;
  const details = (rows: typeof view.details | typeof view.keyDetails) => (
    <dl className="grid gap-1 break-all text-sm">
      {rows.map(
        ([label, value]) =>
          value && (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd className="font-mono">{value}</dd>
            </Fragment>
          ),
      )}
    </dl>
  );
  return (
    <>
      <h3>Register your party</h3>
      {details(view.details)}
      <details>
        <summary className="cursor-pointer text-sm">Wallet key details</summary>
        <Label htmlFor="canton-key-index">Canton key index</Label>
        <Input
          id="canton-key-index"
          type="number"
          min={0}
          max={MAX_KEY_INDEX}
          value={index}
          onChange={(event) => {
            setIndex(event.target.value);
            wizard.changeSnapKeyIndex();
          }}
        />
        {details(view.keyDetails)}
      </details>
      {view.error && <p role="alert">{view.error}</p>}
      <LoadingButton loading={busy} disabled={!view.enabled} onClick={() => void wizard.submitSnap(index)}>
        {view.label}
      </LoadingButton>
    </>
  );
}
