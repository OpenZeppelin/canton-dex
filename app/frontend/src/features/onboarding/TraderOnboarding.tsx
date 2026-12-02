import type { DexClient, Onboarding } from '@canton-dex/client';
import { Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import { useWalletConnection } from '../../app/walletConnection';
import { OnboardingJourney, statusViews } from './OnboardingJourney';
import { ApplicationForm } from './ApplicationForm';
import { ApplicationDetails, ReviewOutcome } from './ApplicationDetails';
import { PartySetup } from './PartySetup';
import './onboarding.css';

function retryFor({ id, status, party }: Onboarding, api: DexClient['onboarding']) {
  if (status === 'PARTY_UNRESOLVED' && party?.preparationId) {
    return {
      label: 'Retry signed registration',
      run: () => api.confirmParty(id, { preparationId: party.preparationId }),
    };
  }
  if (status === 'LEDGER_PENDING' || status === 'LEDGER_UNRESOLVED') {
    return { label: 'Retry pool access', run: () => api.issue(id) };
  }
}

export function TraderOnboarding({ client }: { client: DexClient }) {
  const { session, connection } = useWalletConnection();
  const mine = useAsync((signal) => client.onboarding.mine({ signal }), {
    pollWhile: (latest) => latest !== null && !statusViews[latest.status].updatesPaused,
  });
  const onboarding = mine.data;
  const view = onboarding ? statusViews[onboarding.status] : {};
  const walletControl = session && !view.registersParty && (
    <Button variant="secondary" onClick={connection.disconnect}>
      Disconnect MetaMask
    </Button>
  );
  const retryAction = onboarding && retryFor(onboarding, client.onboarding);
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
      <section className="flex flex-col gap-4">
        <h1>Trader home</h1>
        <p role="status">Your venue access is ready.</p>
        {walletControl}
      </section>
    );
  }

  return (
    <section className="onboarding-page flex flex-col gap-6">
      <h1>Trader onboarding</h1>
      {!onboarding && walletControl}
      <ErrorBanner error={mine.error} onRetry={mine.reload} />
      {onboarding === undefined && !mine.error && <p role="status">Loading your application…</p>}
      {onboarding !== undefined && <OnboardingJourney onboarding={onboarding} />}
      {onboarding === null && <ApplicationForm client={client} onSubmitted={mine.reload} />}
      {onboarding && (
        <>
          <Card>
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
              {walletControl}
              {view.registersParty && (
                <PartySetup
                  key={JSON.stringify([onboarding.accountId, onboarding.id])}
                  client={client}
                  request={onboarding}
                  onChanged={mine.reload}
                />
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
          <ApplicationDetails onboarding={onboarding} />
        </>
      )}
    </section>
  );
}
