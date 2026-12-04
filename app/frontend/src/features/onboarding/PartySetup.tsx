import type { DexClient, Onboarding } from '@canton-dex/client';
import { createPartySetupWizard } from '@canton-dex/client/wallets';
import { Banner, Button, Input, Label, LoadingButton } from '@openzeppelin/ui-components';
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useWalletConnection } from '../../app/walletConnection';
import { chooseAnotherPartyLabel, disconnectMetaMaskLabel } from './labels';
import { PartyRegistration } from './PartyRegistration';

type Wizard = ReturnType<typeof createPartySetupWizard>;

interface SetupProps {
  client: DexClient;
  onboarding: Onboarding;
  onChanged: () => void;
}

export function PartySetup({ client, onboarding, onChanged }: SetupProps) {
  const { connection } = useWalletConnection();
  const initialOnboarding = useRef(onboarding);
  const [wizard, setWizard] = useState<Wizard>();
  useLayoutEffect(() => {
    const controller = createPartySetupWizard({
      onboarding: initialOnboarding.current,
      api: client.onboarding,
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
    wizard?.syncOnboarding(onboarding);
  }, [onboarding, wizard]);

  return wizard && <PartySteps wizard={wizard} client={client} onboarding={onboarding} onChanged={onChanged} />;
}

type StepProps = { wizard: Wizard; state: ReturnType<Wizard['getSnapshot']> };

function PartySteps({ wizard, client, onboarding, onChanged }: SetupProps & { wizard: Wizard }) {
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
    void wizard.changeParty();
  }

  return (
    <section ref={section} className="grid w-full gap-3" aria-label="Party setup">
      {onboarding.status === 'PARTY_CONFLICT' && state.phase !== 'verified' && (
        <p role="alert">The DEX couldn’t link this party to your account. Choose another party.</p>
      )}
      <fieldset
        className="grid min-w-0 gap-3"
        disabled={state.discarding || (state.busy && state.phase !== 'wallet' && !state.submitted)}
      >
        {state.phase === 'intent' && (
          <>
            <h3>Create or link a party</h3>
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
              <Button
                variant="secondary"
                onClick={() => {
                  wizard.chooseIntent('existing');
                }}
              >
                Use a party hosted on another node
              </Button>
            </div>
          </>
        )}
        {state.phase === 'wallet' && <WalletChoices wizard={wizard} state={state} />}
        {state.snapSession && (
          <PartyRegistration
            client={client}
            onboarding={onboarding}
            session={state.snapSession}
            onChanged={onChanged}
          />
        )}
        {state.phase === 'party' && <LinkParty wizard={wizard} state={state} onChangeParty={changeParty} />}
        {state.phase === 'verified' && (
          <>
            <h3>Party verified</h3>
            <p role="status">
              The venue verified that you control <code className="break-all">{state.partyId}</code>.
            </p>
          </>
        )}
      </fieldset>
      {state.error && (
        <Banner variant="error" dismissible={false}>
          {state.error}
        </Banner>
      )}
      {state.phase !== 'intent' && state.phase !== 'verified' && (
        <Button className="w-fit" variant="link" disabled={state.discarding} onClick={wizard.goBack}>
          {state.phase === 'snap' ? disconnectMetaMaskLabel : 'Back'}
        </Button>
      )}
    </section>
  );
}

function WalletChoices({ wizard, state }: StepProps) {
  return (
    <>
      <h3>Choose a wallet</h3>
      {state.submitted && (
        <p role="status">
          Reconnect the wallet that controls <code className="break-all whitespace-break-spaces">{state.partyId}</code>{' '}
          to approve again.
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
          wizard.chooseParty(event.target.value);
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
          Waiting for Canton to confirm the transaction. If you closed the wallet before approving, choose Authorize
          again.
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
              {chooseAnotherPartyLabel}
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
