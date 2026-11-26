import type { DexClient } from '@canton-dex/client';
import { Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import { MetaMaskConnection, useWalletConnection } from '../../app/walletConnection';
import { OnboardingJourney, statusViews } from './OnboardingJourney';
import { ApplicationForm } from './ApplicationForm';
import { ApplicationDetails, ReviewOutcome } from './ApplicationDetails';
import { PartyRegistration } from './PartyRegistration';
import './onboarding.css';

export function TraderOnboarding({ client }: { client: DexClient }) {
  const { session } = useWalletConnection();
  const mine = useAsync((signal) => client.onboarding.mine({ signal }), {
    pollWhile: (latest) => latest !== null && !statusViews[latest.status].final,
  });
  const onboarding = mine.data;
  const view = onboarding ? statusViews[onboarding.status] : {};
  const walletControl = (view.registersParty || session) && <MetaMaskConnection />;
  // The wallet is never asked to sign the same preparation twice: a retry sends the preparation alone.
  const retry = useAction(async () => {
    if (!onboarding?.party) return;
    try {
      await client.onboarding.confirmParty(onboarding.id, { preparationId: onboarding.party.preparationId });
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
              {view.registersParty && !session && <p>Connect MetaMask to register your party.</p>}
              {walletControl}
              {view.registersParty && session && (
                <PartyRegistration client={client} onboarding={onboarding} session={session} onChanged={mine.reload} />
              )}
              {onboarding.status === 'PARTY_CONFLICT' && (
                <p role="alert">This party could not be linked to your account. Contact the venue operator.</p>
              )}
              {view.retryLabel && (
                <>
                  <ErrorBanner error={retry.error} />
                  <Button
                    disabled={retry.pending}
                    onClick={() => {
                      void retry.perform();
                    }}
                  >
                    {view.retryLabel}
                  </Button>
                </>
              )}
              {!view.final && (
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
