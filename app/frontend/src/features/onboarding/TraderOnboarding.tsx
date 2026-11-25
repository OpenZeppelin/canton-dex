import type { DexClient, OnboardingStatus } from '@canton-dex/client';
import { Banner, Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { useAction, useAsync } from '../../app/useAsync';
import { MetaMaskConnection, useWalletConnection } from '../../app/walletConnection';
import { LedgerVersion } from '../ledger/LedgerVersion';
import { OnboardingJourney } from './OnboardingJourney';
import { ApplicationForm } from './ApplicationForm';
import { ApplicationDetails, ApprovedPoolCount } from './ApplicationDetails';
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

const terminal: readonly OnboardingStatus[] = ['REJECTED', 'PARTY_CONFLICT', 'COMPLETED'];

export function TraderOnboarding({ client }: { client: DexClient }) {
  const { session } = useWalletConnection();
  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client], {
    pollWhile: (item) => item !== null && !terminal.includes(item.status),
  });
  const request = onboarding.data;
  const review = request?.review;
  const registerParty = request?.status === 'AWAITING_PARTY' || request?.status === 'PARTY_REJECTED';
  const walletControl = (registerParty || session) && <MetaMaskConnection />;
  const retryLabel = request?.status === 'PARTY_UNRESOLVED' ? 'Retry signed registration'
    : request?.status === 'LEDGER_UNRESOLVED' && request.party?.confirmed ? 'Retry pool access' : undefined;
  const retry = useAction(async () => {
    if (!retryLabel || !request?.party) return;
    try {
      await client.onboarding.confirmParty(request.id, { preparationId: request.party.preparationId });
    } finally {
      onboarding.reload();
    }
  });

  if (request?.status === 'COMPLETED') {
    return (
      <section className="flex flex-col gap-4">
        <h1>Trader home</h1>
        <p role="status">Your venue access is ready.</p>
        {walletControl}
        <LedgerVersion client={client} />
      </section>
    );
  }

  return (
    <section className="onboarding-page flex flex-col gap-6">
      <h1>Trader onboarding</h1>
      {!request && walletControl}
      {onboarding.error && (
        <Banner variant="error" dismissible={false}>
          {onboarding.error.message} <Button variant="link" onClick={onboarding.reload}>Try again</Button>
        </Banner>
      )}
      {request === undefined && onboarding.loading && <p role="status">Loading your application…</p>}
      {request !== undefined && <OnboardingJourney onboarding={request} />}
      {request === null && <ApplicationForm client={client} onSubmitted={onboarding.reload} />}
      {request && (
        <>
          <Card>
            <CardHeader><h2>Venue review</h2></CardHeader>
            <CardContent className="flex flex-col items-start gap-3">
              {!review ? <p>Waiting for the venue operator to review your application.</p>
                : review.decision === 'REJECTED' ? <p>Application rejected by the venue.</p> : (
                  <>
                    <p>Application approved.</p>
                    <ApprovedPoolCount review={review} />
                  </>
                )}
              {progressMessages[request.status] && <p role="status">{progressMessages[request.status]}</p>}
              {registerParty && !session && <p>Connect MetaMask to register your party.</p>}
              {walletControl}
              {registerParty && session && (
                <PartyRegistration client={client} request={request} session={session} onChanged={onboarding.reload} />
              )}
              {request.status === 'PARTY_CONFLICT' && <p role="alert">This party could not be linked to your account. Contact the venue operator.</p>}
              {retryLabel && request.party && (
                <>
                  {retry.error && <Banner variant="error" dismissible={false}>{retry.error.message}</Banner>}
                  <Button disabled={retry.pending} onClick={() => { void retry.perform(); }}>{retryLabel}</Button>
                </>
              )}
              {!terminal.includes(request.status) && (
                <Button variant="secondary" onClick={onboarding.reload}>Check for updates</Button>
              )}
            </CardContent>
          </Card>
          <ApplicationDetails onboarding={request} />
        </>
      )}
    </section>
  );
}
