import type { DexClient, OnboardingStatus } from '@canton-dex/client';
import { Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import { MetaMaskConnection, useWalletConnection } from '../../app/walletConnection';
import { OnboardingJourney } from './OnboardingJourney';
import { ApplicationForm } from './ApplicationForm';
import { ApplicationDetails, ReviewOutcome } from './ApplicationDetails';
import { PartyRegistration } from './PartyRegistration';
import './onboarding.css';

const progressMessages: Partial<Record<OnboardingStatus, string>> = {
  PARTY_SUBMITTING: 'Waiting for the participant to confirm your signed registration.',
  PARTY_UNRESOLVED: 'Your signature is saved. You can check for confirmation or retry the same signed registration.',
  PARTY_REJECTED: 'The participant rejected the registration. Prepare a new request with your wallet.',
  LEDGER_PENDING: 'Your party is registered. Pool access is pending.',
  LEDGER_SUBMITTING: 'Waiting for Canton to confirm your pool access.',
  LEDGER_UNRESOLVED: 'Canton has not confirmed your pool access yet.',
};

/** Statuses that no further read can change. */
const FINAL_STATUSES: readonly OnboardingStatus[] = ['REJECTED', 'PARTY_CONFLICT', 'COMPLETED'];

export function TraderOnboarding({ client }: { client: DexClient }) {
  const { session } = useWalletConnection();
  const mine = useAsync((signal) => client.onboarding.mine({ signal }), {
    pollWhile: (latest) => latest !== null && !FINAL_STATUSES.includes(latest.status),
  });
  const onboarding = mine.data;
  const awaitingRegistration = onboarding?.status === 'AWAITING_PARTY' || onboarding?.status === 'PARTY_REJECTED';
  const walletControl = (awaitingRegistration || session) && <MetaMaskConnection />;
  const retryLabel =
    onboarding?.status === 'PARTY_UNRESOLVED'
      ? 'Retry signed registration'
      : onboarding?.status === 'LEDGER_UNRESOLVED' || onboarding?.status === 'LEDGER_PENDING'
        ? 'Retry pool access'
        : undefined;
  // Reads never send ledger commands, so an interrupted registration or issuance resumes only from here.
  // It resubmits the saved signature: the wallet is never asked to sign the same preparation twice.
  const retry = useAction(async () => {
    if (!retryLabel || !onboarding?.party) return;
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
              {progressMessages[onboarding.status] && <p role="status">{progressMessages[onboarding.status]}</p>}
              {awaitingRegistration && !session && <p>Connect MetaMask to register your party.</p>}
              {walletControl}
              {awaitingRegistration && session && (
                <PartyRegistration client={client} onboarding={onboarding} session={session} onChanged={mine.reload} />
              )}
              {onboarding.status === 'PARTY_CONFLICT' && (
                <p role="alert">This party could not be linked to your account. Contact the venue operator.</p>
              )}
              {retryLabel && (
                <>
                  <ErrorBanner error={retry.error} />
                  <Button
                    disabled={retry.pending}
                    onClick={() => {
                      void retry.perform();
                    }}
                  >
                    {retryLabel}
                  </Button>
                </>
              )}
              {!FINAL_STATUSES.includes(onboarding.status) && (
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
