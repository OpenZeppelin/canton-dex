import type { DexClient, Onboarding } from '@canton-dex/client';
import { useState } from 'react';
import { Banner, Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import { useWalletConnection } from '../../app/walletConnection';
import { OnboardingJourney, getOnboardingView } from './OnboardingJourney';
import { ApplicationForm, type ApplicationFields } from './ApplicationForm';
import { ApplicationDetails, ReviewOutcome } from './ApplicationDetails';
import { disconnectMetaMaskLabel, registrationBlockedLabel } from './labels';
import { PartySetup } from './PartySetup';
import './onboarding.css';

function getRetryAction({ id, status, party }: Onboarding, api: DexClient['onboarding']) {
  if (status === 'PARTY_UNRESOLVED' && party?.preparationId) {
    return {
      label: 'Retry signed registration',
      run: () => api.submitParty(id, { preparationId: party.preparationId }),
    };
  }
  if (status === 'LEDGER_PENDING' || status === 'LEDGER_UNRESOLVED') {
    return { label: 'Retry pool access', run: () => api.retryIssuance(id) };
  }
}

export function TraderOnboarding({
  client,
  applicationDraft,
  onApplicationDraftChange,
}: {
  client: DexClient;
  applicationDraft: ApplicationFields | undefined;
  onApplicationDraftChange: (fields: ApplicationFields) => void;
}) {
  const { snapSession, connection } = useWalletConnection();
  const mine = useAsync((signal) => client.onboarding.loadOwnOnboarding({ signal }), {
    pollWhile: (latest) => latest !== null && !getOnboardingView(latest).updatesPaused,
  });
  const onboarding = mine.data;
  const view = getOnboardingView(onboarding);
  const [resumedPreparation, setResumedPreparation] = useState<string>();
  const preparationId = onboarding?.party?.preparationId;
  const showPartySetup = view.setsUpParty || (!!view.block && preparationId === resumedPreparation);
  const walletControl = snapSession && !view.setsUpParty && (
    <Button variant="secondary" onClick={connection.disconnect}>
      {disconnectMetaMaskLabel}
    </Button>
  );
  const retryAction = onboarding && getRetryAction(onboarding, client.onboarding);
  const retry = useAction(async () => {
    if (!retryAction) return;
    try {
      await retryAction.run();
    } finally {
      mine.reload();
    }
  });

  if (onboarding?.status === 'COMPLETED') {
    return (
      <section className="venue-workspace">
        <h1>Trader home</h1>
        <Card className="workspace-card access-ready">
          <p role="status">Your venue access is ready.</p>
          {walletControl}
        </Card>
      </section>
    );
  }

  return (
    <section className="venue-workspace onboarding-page">
      <h1>Trader onboarding</h1>
      {!onboarding && walletControl}
      <ErrorBanner error={mine.error} onRetry={mine.reload} />
      {onboarding === undefined && !mine.error && <p role="status">Loading your application…</p>}
      <div className="workspace-columns onboarding-columns">
        <div className="onboarding-main">
          {onboarding === null && (
            <ApplicationForm
              client={client}
              draft={applicationDraft}
              onDraftChange={onApplicationDraftChange}
              onSubmitted={mine.reload}
            />
          )}
          {onboarding && (
            <Card className="workspace-card">
              <CardHeader>
                <h2>Venue review</h2>
              </CardHeader>
              <CardContent className="flex flex-col items-start gap-3">
                {onboarding.review ? (
                  <ReviewOutcome review={onboarding.review} />
                ) : (
                  <p>Waiting for the venue operator to review your application.</p>
                )}
                {view.message && <p role="status">{view.message}</p>}
                {view.block && (
                  <Banner variant="error" dismissible={false} title={registrationBlockedLabel}>
                    {view.block}
                  </Banner>
                )}
                {view.block && !showPartySetup && (
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setResumedPreparation(preparationId);
                    }}
                  >
                    Resume after resolving the issue
                  </Button>
                )}
                {walletControl}
                {(view.setsUpParty || view.block) && (
                  <div hidden={!showPartySetup}>
                    <PartySetup key={onboarding.id} client={client} onboarding={onboarding} onChanged={mine.reload} />
                  </div>
                )}
                {retryAction && (
                  <>
                    <ErrorBanner error={retry.error} />
                    <Button
                      disabled={retry.pending}
                      onClick={() => {
                        void retry.perform();
                      }}
                    >
                      {retryAction.label}
                    </Button>
                  </>
                )}
                {!view.updatesPaused && (
                  <Button variant="secondary" onClick={mine.reload}>
                    Check for updates
                  </Button>
                )}
              </CardContent>
            </Card>
          )}
        </div>
        {onboarding !== undefined && (
          <aside className="onboarding-aside">
            <OnboardingJourney onboarding={onboarding} />
            {onboarding && <ApplicationDetails onboarding={onboarding} />}
          </aside>
        )}
      </div>
    </section>
  );
}
